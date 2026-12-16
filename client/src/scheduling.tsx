import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { UNRELATED_LEVELS, GuestMobToggles, AutoTopicFrequencyAndRequest } from "./auto-topic";
import type { UnrelatedFrequency } from "./auto-topic";
import { categoryTreeEntries } from "./categories";
import type { CategoryItem } from "./categories";
import { FlavorListEditor } from "./flavor";
import { FriendlinessSlider, ToneSlider } from "./group";
import { CollapsibleFrame } from "./widgets";
import { editInputStyle } from "./settings-form";
import { errMsg, FIELDS } from "./shared";
import type { ScheduleItem, SchedulesData } from "./shared";
import { ConfirmSheet, SheetHeader, TopActionBar } from "./sheets";


// ------------------------------------------------------------------ scheduling (v2.0 / B)

// 曜日ラベルは display-texts.ts に集約（設計書 v3.3）。

function scheduleSummary(s: ScheduleItem): string {
  const freq = s.frequency === "weekly"
    ? T.schedule.freqWeekly(s.weekdays.map((d) => T.schedule.weekdayLabels[d] ?? "").filter(Boolean).join("・"))
    : T.schedule.freqDaily;
  const target = s.target_type === "existing"
    ? (s.target_group_name ? T.schedule.targetExisting(s.target_group_name) : T.schedule.targetMissing)
    : T.schedule.targetNew;
  return `${freq} ${s.times.join("・")} ／ ${target}`;
}

/** グループ一覧の下部に置く「スケジューリング」セクション。スケジュールの一覧・有効/無効・編集・削除と、作成ボタンを出す。 */
export function SchedulingSection({
  data,
  isPending,
  isError,
  onRetry,
  onCreate,
  onEdit,
}: {
  data: SchedulesData | undefined;
  isPending: boolean;
  isError: boolean;
  onRetry: () => void;
  onCreate: () => void;
  onEdit: (s: ScheduleItem) => void;
}) {
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState<ScheduleItem | null>(null);
  const [error, setError] = useState("");
  const toggle = useMutation({
    mutationFn: async (v: { id: number; enabled: boolean }) => await api.setScheduleEnabled(v),
    onSuccess: () => {
      setError("");
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
    },
    onError: (e) => setError(errMsg(e, T.schedule.toggleFailed)),
  });
  const del = useMutation({
    mutationFn: async (id: number) => await api.deleteSchedule({ id }),
    onSuccess: () => {
      setConfirmDelete(null);
      setError("");
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
      // グループ一覧の「スケジュール」表示（枠色・バッジ）は listHome 側の
      // scheduled フラグで決まるため、こちらも即時再取得する。これが無いと
      // サーバ側の全体無効化がローカル無効化ありとして抑制され、一覧の表示が
      // 次の定期再取得（20秒）まで残ってしまう。対象グループに他の
      // スケジュールが残っていれば、再取得後の scheduled は true のままに
      // なる（サーバが残りのスケジュールから再計算するため）。
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setError(errMsg(e, T.common.deleteFailed)),
  });
  const schedules = data?.schedules ?? [];
  return (
    <section aria-label={T.schedule.sectionAria} className="mt-10">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-xl font-black" style={{ color: "var(--text)" }}>{T.schedule.heading}</h2>
        <button
          type="button"
          onClick={onCreate}
          className="rounded-full px-4 py-2 text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.schedule.create}
        </button>
      </div>
      <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
        {T.schedule.description}
      </p>
      {isPending && <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
      {isError && (
        <div className="mt-3">
          <p className="text-sm" style={{ color: "var(--danger)" }}>{T.schedule.loadFailed}</p>
          <button type="button" onClick={onRetry} className="mt-2 rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.reload}
          </button>
        </div>
      )}
      {data && schedules.length === 0 && (
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{T.schedule.empty}</p>
      )}
      <div className="mt-3 flex flex-col gap-3">
        {schedules.map((s) => (
          <div key={s.id} className="rounded-3xl p-4" style={{ background: "var(--surface)" }}>
            <div className="flex items-center gap-2">
              <span className="font-display min-w-0 flex-1 truncate font-bold" style={{ color: "var(--text)" }}>{s.name}</span>
              <label className="flex shrink-0 items-center gap-1.5 text-xs font-bold" style={{ color: "var(--text)" }}>
                <input
                  type="checkbox"
                  checked={s.enabled}
                  disabled={toggle.isPending}
                  onChange={(e) => toggle.mutate({ id: s.id, enabled: e.target.checked })}
                  aria-label={T.schedule.enabledAria(s.name)}
                  className="h-5 w-5"
                  style={{ accentColor: "var(--accent)" }}
                />
                {s.enabled ? T.schedule.enabled : T.schedule.disabled}
              </label>
            </div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{scheduleSummary(s)}</p>
            {(() => {
              const parts = [
                s.target_type === "new"
                  ? s.category_ids.length === 0
                    ? T.schedule.drawFromAll(s.min_members, s.max_members)
                    : T.schedule.drawFromCategories(s.min_members, s.max_members)
                  : "",
                s.allow_guests ? T.schedule.guestsOn : "",
                s.allow_mobs ? T.schedule.mobsOn : "",
                s.target_type === "new" && s.allow_narration ? T.schedule.narrationOn : "",
                s.target_type === "new" && s.web_search ? T.schedule.searchOn : "",
                s.target_type === "new"
                  ? s.friendliness_random
                    ? T.friendliness.scheduleRandomSummary
                    : T.friendliness.scheduleSummary(s.friendliness_level, T.friendliness.labels[s.friendliness_level] ?? "")
                  : "",
                s.target_type === "new"
                  ? s.tone_random
                    ? T.tone.scheduleRandomSummary
                    : T.tone.scheduleSummary(s.tone_level, T.tone.labels[s.tone_level] ?? "")
                  : "",
                s.auto_topic_start ? T.schedule.topicStartOn : "",
              ].filter(Boolean);
              return parts.length ? (
                <p className="mt-0.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{parts.join(" ／ ")}</p>
              ) : null;
            })()}
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                onClick={() => onEdit(s)}
                className="rounded-full px-4 py-1.5 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.common.edit}
              </button>
              <button
                type="button"
                onClick={() => { setConfirmDelete(s); setError(""); }}
                className="rounded-full px-4 py-1.5 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
              >
                {T.common.delete}
              </button>
            </div>
          </div>
        ))}
      </div>
      {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      {confirmDelete && (
        <ConfirmSheet
          title={T.schedule.deleteTitle(confirmDelete.name)}
          body={T.schedule.deleteBody}
          confirmLabel={T.common.deleteConfirm}
          busy={del.isPending}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => del.mutate(confirmDelete.id)}
        />
      )}
    </section>
  );
}

/** スケジュールの作成・編集シート。スケジュール側ではキャラを指定しない（対象チャットの設定を参照するため）。新規チャット型の時だけカテゴリ・人数・フレーバーを指定する。 */
export function ScheduleEditSheet({
  initial,
  eligibleGroups,
  categories,
  onClose,
}: {
  initial: ScheduleItem | null;
  eligibleGroups: SchedulesData["eligible_groups"];
  categories: CategoryItem[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const F = FIELDS.createSchedule;
  const [name, setName] = useState(initial?.name ?? "");
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [frequency, setFrequency] = useState<"daily" | "weekly">(initial?.frequency === "weekly" ? "weekly" : "daily");
  const [weekdays, setWeekdays] = useState<number[]>(initial?.weekdays ?? []);
  const [times, setTimes] = useState<string[]>(initial && initial.times.length ? initial.times : ["08:00"]);
  const [targetType, setTargetType] = useState<"existing" | "new">(initial?.target_type === "new" ? "new" : "existing");
  const [targetGroupId, setTargetGroupId] = useState<number | null>(initial?.target_group_id ?? null);
  const [categoryIds, setCategoryIds] = useState<number[]>(initial?.category_ids ?? []);
  const [minMembers, setMinMembers] = useState(initial?.min_members ?? 2);
  const [maxMembers, setMaxMembers] = useState(initial?.max_members ?? 4);
  const [allowGuests, setAllowGuests] = useState(initial?.allow_guests ?? false);
  const [allowMobs, setAllowMobs] = useState(initial?.allow_mobs ?? false);
  const [allowNarration, setAllowNarration] = useState(initial?.allow_narration ?? false);
  const [webSearch, setWebSearch] = useState(initial?.web_search ?? false);
  // 友好度（2026-12-07 追加要望）: 新規チャット型で作成されるグループ全体の
  // 友好度レベル。既定は 3（ふつう）。メンバーはスケジュール側では決まらない
  // ため、メンバー別上書きは持たない。
  const [friendlinessLevel, setFriendlinessLevel] = useState(initial?.friendliness_level ?? 3);
  // ゲージのランダム設定（2026-12-07 変更）: ランダムボタンは有効化のトグル。
  // 有効のまま保存すると、スケジュールには「ランダム」という設定自体が
  // 保存され、発火してグループを作るたびに値が振り直される。レベル側は
  // ランダム解除時に戻る固定値として保持される。既定はどちらも無効。
  const [friendlinessRandom, setFriendlinessRandom] = useState(initial?.friendliness_random ?? false);
  // トーン（2026-12-07）: 友好度とは独立した第2のゲージ。全体レベルのみ
  // （メンバー別はスケジュール側では決まらない）。既定は 3（ふつう）。
  const [toneLevel, setToneLevel] = useState(initial?.tone_level ?? 3);
  const [toneRandom, setToneRandom] = useState(initial?.tone_random ?? false);
  const [autoTopicStart, setAutoTopicStart] = useState(initial?.auto_topic_start ?? false);
  const [autoTopicUnrelatedIdx, setAutoTopicUnrelatedIdx] = useState(() =>
    Math.max(0, UNRELATED_LEVELS.indexOf((initial?.auto_topic_unrelated ?? "sometimes") as UnrelatedFrequency)),
  );
  const [autoTopicRequest, setAutoTopicRequest] = useState(initial?.auto_topic_request ?? "");
  const [showAutomationSettings, setShowAutomationSettings] = useState(false);
  // 自動化の設定シート内の編集中の値（シートで確定するまで親へ反映しない）。
  const [draftUnrelatedIdx, setDraftUnrelatedIdx] = useState(0);
  const [draftRequest, setDraftRequest] = useState("");
  const [flavors, setFlavors] = useState<string[]>(initial?.flavors ?? []);
  const [error, setError] = useState("");
  const [step, setStep] = useState<1 | 2>(1);

  // 生成時刻は保存用・検証用で同じ整形（空白除去・空欄除去）を使うため1回だけ計算する。
  const cleanedTimes = times.map((t) => t.trim()).filter(Boolean);
  const buildPayload = () => ({
    name: name.trim(),
    enabled,
    frequency,
    weekdays,
    times: cleanedTimes,
    target_type: targetType,
    target_group_id: targetType === "existing" ? targetGroupId : null,
    category_ids: categoryIds,
    min_members: minMembers,
    max_members: maxMembers,
    allow_guests: allowGuests,
    allow_mobs: allowMobs,
    allow_narration: allowNarration,
    web_search: webSearch,
    friendliness_level: friendlinessLevel,
    friendliness_random: friendlinessRandom,
    tone_level: toneLevel,
    tone_random: toneRandom,
    auto_topic_start: autoTopicStart,
    auto_topic_unrelated: UNRELATED_LEVELS[autoTopicUnrelatedIdx] ?? "sometimes",
    auto_topic_request: autoTopicRequest,
    flavors,
  });
  const save = useMutation({
    mutationFn: async () => {
      const p = buildPayload();
      return initial ? await api.updateSchedule({ id: initial.id, ...p }) : await api.createSchedule(p);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
      // 作成・対象グループの変更はグループ一覧の「スケジュール」表示
      // （listHome の scheduled フラグ）にも影響するため、削除時と同様に
      // こちらも即時再取得する。
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });
  const submit = () => {
    if (!name.trim()) { setError(T.scheduleEdit.nameRequired); return; }
    if (cleanedTimes.length === 0) { setError(T.scheduleEdit.timeRequired); return; }
    if (frequency === "weekly" && weekdays.length === 0) { setError(T.scheduleEdit.weekdayRequired); return; }
    if (targetType === "existing" && targetGroupId == null) { setError(T.scheduleEdit.targetGroupRequired); return; }
    // 新規チャット型でカテゴリ未指定の場合は全キャラが対象になるため、未指定でも保存できる。
    if (minMembers > maxMembers) { setError(T.scheduleEdit.membersRangeError); return; }
    setError("");
    save.mutate();
  };
  // 対象グループの選択肢。編集時に現在の対象が選択肢（なりきり無効・解散していない
  // グループ）に無い場合は、現状が分かるよう注記つきで1件追加する。
  const groupOptions = [...eligibleGroups];
  if (initial?.target_group_id != null && !groupOptions.some((g) => g.id === initial.target_group_id)) {
    groupOptions.push({ id: initial.target_group_id, name: T.scheduleEdit.targetGroupUnavailable(initial.target_group_name ?? T.scheduleEdit.unknownGroup) });
  }
  const toggleWeekday = (d: number) =>
    setWeekdays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort((a, b) => a - b)));
  const toggleCategory = (id: number) =>
    setCategoryIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const goNextSchedule = () => {
    if (targetType === "existing" && targetGroupId == null) { setError(T.scheduleEdit.targetGroupRequired); return; }
    if (minMembers > maxMembers) { setError(T.scheduleEdit.membersRangeError); return; }
    setError("");
    setStep(2);
  };

  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={initial ? T.scheduleEdit.titleEdit : T.scheduleEdit.titleCreate}>
      <div className="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        {step === 1 ? (
          <TopActionBar
            title={initial ? T.scheduleEdit.titleEdit : T.scheduleEdit.titleCreate}
            stepLabel={`${T.common.stepIndicator(1, 2)} ${T.scheduleEdit.targetHeading}`}
            leftLabel={T.common.cancel}
            onLeft={onClose}
            rightLabel={T.common.next}
            onRight={goNextSchedule}
            onClose={onClose}
          />
        ) : (
          <TopActionBar
            title={initial ? T.scheduleEdit.titleEdit : T.scheduleEdit.titleCreate}
            stepLabel={`${T.common.stepIndicator(2, 2)} ${T.common.stepSettings}`}
            leftLabel={T.common.back}
            onLeft={() => setStep(1)}
            rightLabel={save.isPending ? T.common.saving : initial ? T.common.save : T.scheduleEdit.create}
            onRight={submit}
            rightDisabled={save.isPending}
            onClose={onClose}
          />
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {step === 2 && (
        <>
        <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="schedule-name">
          {T.scheduleEdit.nameLabel}
        </label>
        <input
          id="schedule-name"
          {...F.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={T.scheduleEdit.namePlaceholder}
          className="mt-1 w-full rounded-2xl px-3 py-2.5"
          style={editInputStyle}
        />
        <label className="mt-3 flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-5 w-5" style={{ accentColor: "var(--accent)" }} />
          {T.scheduleEdit.enableLabel}
        </label>

        <p className="mt-5 text-sm font-bold" style={{ color: "var(--text)" }}>{T.scheduleEdit.frequencyHeading}</p>
        <div className="mt-2 flex flex-col gap-1" role="radiogroup" aria-label={T.scheduleEdit.frequencyAria}>
          {(
            [
              { key: "daily", label: T.scheduleEdit.freqDaily },
              { key: "weekly", label: T.scheduleEdit.freqWeekly },
            ] as const
          ).map((o) => (
            <label key={o.key} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-2 py-1.5" style={{ background: frequency === o.key ? "var(--accent-soft)" : "transparent" }}>
              <input type="radio" name="schedule-frequency" checked={frequency === o.key} onChange={() => setFrequency(o.key)} aria-label={o.label} className="h-5 w-5 shrink-0" />
              <span className="font-bold" style={{ color: "var(--text)" }}>{o.label}</span>
            </label>
          ))}
        </div>
        {frequency === "weekly" && (
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={T.scheduleEdit.weekdaysAria}>
            {T.schedule.weekdayLabels.map((label, d) => {
              const on = weekdays.includes(d);
              return (
                <button
                  key={d}
                  type="button"
                  onClick={() => toggleWeekday(d)}
                  aria-pressed={on}
                  aria-label={T.scheduleEdit.weekdayAria(label)}
                  className="h-10 w-10 rounded-full text-sm font-bold"
                  style={
                    on
                      ? { background: "var(--accent)", color: "#fff" }
                      : { background: "var(--surface-alt)", color: "var(--text)" }
                  }
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}
        <p className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.scheduleEdit.timesHeading}</p>
        <div className="mt-2 flex flex-col gap-2">
          {times.map((t, i) => (
            <div key={i} className="flex items-center gap-2">
              <input
                type="time"
                value={t}
                onChange={(e) => setTimes((prev) => prev.map((x, j) => (j === i ? e.target.value : x)))}
                aria-label={T.scheduleEdit.timeAria(i)}
                className="rounded-2xl px-3 py-2.5"
                style={editInputStyle}
              />
              {times.length > 1 && (
                <button
                  type="button"
                  onClick={() => setTimes((prev) => prev.filter((_, j) => j !== i))}
                  aria-label={T.scheduleEdit.timeDeleteAria(i)}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-base"
                  style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {times.length < 10 && (
            <button
              type="button"
              onClick={() => setTimes((prev) => [...prev, "12:00"])}
              className="self-start rounded-full px-4 py-2 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.scheduleEdit.addTime}
            </button>
          )}
        </div>

        </>
        )}
        {step === 1 && (
        <>
        <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.scheduleEdit.targetHeading}</p>
        <div className="mt-2 flex flex-col gap-1" role="radiogroup" aria-label={T.scheduleEdit.targetTypeAria}>
          {(
            [
              { key: "existing", label: T.scheduleEdit.targetExistingLabel, desc: T.scheduleEdit.targetExistingDesc },
              { key: "new", label: T.scheduleEdit.targetNewLabel, desc: T.scheduleEdit.targetNewDesc },
            ] as const
          ).map((o) => (
            <label key={o.key} className="flex cursor-pointer items-start gap-3 rounded-2xl px-2 py-2" style={{ background: targetType === o.key ? "var(--accent-soft)" : "transparent" }}>
              <input type="radio" name="schedule-target-type" checked={targetType === o.key} onChange={() => setTargetType(o.key)} aria-label={o.label} className="mt-0.5 h-5 w-5 shrink-0" />
              <span>
                <span className="block font-bold" style={{ color: "var(--text)" }}>{o.label}</span>
                <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{o.desc}</span>
              </span>
            </label>
          ))}
        </div>

        {targetType === "existing" && (
          <div className="mt-3">
            <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="schedule-target-group">
              {T.scheduleEdit.targetGroupLabel}
            </label>
            <select
              id="schedule-target-group"
              value={targetGroupId === null ? "" : String(targetGroupId)}
              onChange={(e) => setTargetGroupId(e.target.value === "" ? null : Number(e.target.value))}
              className="mt-1 w-full rounded-2xl px-3 py-2.5"
              style={editInputStyle}
            >
              <option value="">{T.scheduleEdit.targetGroupPlaceholder}</option>
              {groupOptions.map((g) => (
                <option key={g.id} value={String(g.id)}>{g.name}</option>
              ))}
            </select>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.scheduleEdit.targetGroupNote}
            </p>
          </div>
        )}

        {targetType === "new" && (
          <div className="mt-3 flex flex-col gap-3">
            {/* 新規チャット型の設定は4つの開閉枠にまとめる（2026-12-08、
                利用者要望）: 抽選するカテゴリ／ゲスト・モブ・ナレーション／
                友好度・トーン／フレーバー。初期状態は全て閉じている。 */}
            <CollapsibleFrame title={T.scheduleEdit.drawCategoriesTitle}>
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.scheduleEdit.drawCategoriesNote}
            </p>
            {categories.length === 0 && (
              <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.scheduleEdit.noCategorySelected}</p>
            )}
            <div className="mt-2 flex flex-col gap-2" role="group" aria-label={T.common.categoryFilterGroupAria}>
              {categoryTreeEntries(categories).map(({ cat, depth }) => {
                const selected = categoryIds.includes(cat.id);
                return (
                  <label
                    key={cat.id}
                    className="flex items-center gap-3 rounded-2xl px-4 py-3"
                    style={{
                      background: selected ? "var(--accent-soft)" : "var(--surface-alt)",
                      color: "var(--text)",
                      outline: selected ? "2px solid var(--accent)" : "none",
                      marginLeft: depth * 20,
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => toggleCategory(cat.id)}
                      aria-label={T.common.categoryAria(cat.name)}
                      className="h-5 w-5 shrink-0"
                      style={{ accentColor: "var(--accent)" }}
                    />
                    <span className="font-bold">
                      {depth > 0 && <span aria-hidden="true" style={{ color: "var(--dim)" }}>└ </span>}
                      {cat.name}
                    </span>
                    {selected && <span className="ml-auto text-xs font-bold" style={{ color: "var(--accent)" }}>{T.common.selected}</span>}
                  </label>
                );
              })}
            </div>
            {categories.length > 0 && categoryIds.length === 0 && (
              <p className="mt-2 rounded-2xl px-3 py-2 text-xs font-bold" role="status" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
                {T.scheduleEdit.noCategorySelected}
              </p>
            )}
            <div className="mt-3 flex items-center gap-3">
              <label className="text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="schedule-min-members">{T.scheduleEdit.membersLabel}</label>
              <select
                id="schedule-min-members"
                value={String(minMembers)}
                onChange={(e) => setMinMembers(Number(e.target.value))}
                aria-label={T.scheduleEdit.minMembersAria}
                className="rounded-2xl px-3 py-2"
                style={editInputStyle}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n} value={String(n)}>{T.common.memberCount(n)}</option>
                ))}
              </select>
              <span style={{ color: "var(--dim)" }}>〜</span>
              <select
                value={String(maxMembers)}
                onChange={(e) => setMaxMembers(Number(e.target.value))}
                aria-label={T.scheduleEdit.maxMembersAria}
                className="rounded-2xl px-3 py-2"
                style={editInputStyle}
              >
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n} value={String(n)}>{T.common.memberCount(n)}</option>
                ))}
              </select>
            </div>
            </CollapsibleFrame>
            <CollapsibleFrame title={T.scheduleEdit.guestMobNarrationTitle}>
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.scheduleEdit.guestMobNarrationNote}
            </p>
            <GuestMobToggles
              containerClassName="mt-2 flex flex-col gap-1"
              variant="simple"
              value={{ guests: allowGuests, mobs: allowMobs, narration: allowNarration, search: webSearch }}
              onChange={(v) => { setAllowGuests(v.guests); setAllowMobs(v.mobs); setAllowNarration(v.narration); setWebSearch(v.search ?? false); }}
              labels={{ guests: T.schedule.guestsOn, mobs: T.schedule.mobsOn, narration: T.schedule.narrationOn, search: T.schedule.searchOn }}
            />
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.webSearch.desc}
            </p>
            </CollapsibleFrame>
            <CollapsibleFrame title={T.scheduleEdit.gaugesTitle}>
            {/* 友好度（2026-12-07 追加要望）: 新規作成時に全体レベルをスライダーで
                設定でき、作成されるグループへそのまま引き継がれる。既定は 3。
                ランダムボタンは有効化のトグル（2026-12-07 変更）: 有効のまま
                保存すると「ランダム」という設定自体がスケジュールに保存され、
                発火してグループを作るたびに 1〜5 が振り直される。有効中は
                スライダー側のバッジが「ランダム」になり、特定の数字は出ない。
                スライダーを手で動かすか、ボタンをもう一度押すと解除される。 */}
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.friendliness.scheduleHeading}</p>
              <button
                type="button"
                aria-label={T.friendliness.randomAria}
                aria-pressed={friendlinessRandom}
                onClick={() => setFriendlinessRandom((v) => !v)}
                className="shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-bold"
                style={
                  friendlinessRandom
                    ? { background: "var(--accent)", color: "#fff", border: "1px solid var(--accent)" }
                    : { background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }
                }
              >
                {T.friendliness.randomButton}
              </button>
            </div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.friendliness.scheduleDesc}
            </p>
            <div className="mt-2">
              <FriendlinessSlider
                value={friendlinessLevel}
                onChange={(lv) => { setFriendlinessLevel(lv); setFriendlinessRandom(false); }}
                ariaLabel={T.friendliness.scheduleAria}
                isRandom={friendlinessRandom}
              />
            </div>
            {/* トーン（2026-12-07）: 友好度と対称に、新規作成時に全体レベルを
                スライダーで設定でき、作成されるグループへ引き継がれる。既定3。
                ランダムボタンも友好度と同じ有効化トグル。 */}
            <div className="mt-4 flex items-center justify-between gap-2">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.tone.scheduleHeading}</p>
              <button
                type="button"
                aria-label={T.tone.randomAria}
                aria-pressed={toneRandom}
                onClick={() => setToneRandom((v) => !v)}
                className="shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-bold"
                style={
                  toneRandom
                    ? { background: "var(--accent)", color: "#fff", border: "1px solid var(--accent)" }
                    : { background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }
                }
              >
                {T.tone.randomButton}
              </button>
            </div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.tone.scheduleDesc}
            </p>
            <div className="mt-2">
              <ToneSlider
                value={toneLevel}
                onChange={(lv) => { setToneLevel(lv); setToneRandom(false); }}
                ariaLabel={T.tone.scheduleAria}
                isRandom={toneRandom}
              />
            </div>
            </CollapsibleFrame>
            <CollapsibleFrame title={T.scheduleEdit.flavorsTitle}>
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.scheduleEdit.flavorsNote}
            </p>
            <div className="mt-2">
              <FlavorListEditor value={flavors} onChange={setFlavors} />
            </div>
            </CollapsibleFrame>
          </div>
        )}

        </>
        )}
        {step === 2 && (
        <div className="mt-1">
          <label className="flex items-center gap-2 text-sm font-bold" style={{ color: "var(--text)" }}>
            <input type="checkbox" checked={autoTopicStart} onChange={(e) => setAutoTopicStart(e.target.checked)} className="h-5 w-5" style={{ accentColor: "var(--accent)" }} />
            {T.scheduleEdit.autoTopicStartLabel}
          </label>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.scheduleEdit.autoTopicStartNote}
          </p>
          {autoTopicStart && (
            <button
              type="button"
              onClick={() => {
                setDraftUnrelatedIdx(autoTopicUnrelatedIdx);
                setDraftRequest(autoTopicRequest);
                setShowAutomationSettings(true);
              }}
              aria-label={T.autoTopic.automationSettingsAria}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.scheduleEdit.automationSettingsButton}
            </button>
          )}
        </div>
        )}

        {showAutomationSettings && (
          <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.autoTopic.automationSettingsAria} style={{ zIndex: 60 }}>
            <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
              <SheetHeader title={T.autoTopic.automationSettingsTitle} closeAria={T.common.close} onClose={() => setShowAutomationSettings(false)} />
              <AutoTopicFrequencyAndRequest
                unrelatedIdx={draftUnrelatedIdx}
                onUnrelatedChange={setDraftUnrelatedIdx}
                requestText={draftRequest}
                onRequestChange={setDraftRequest}
                requestFieldProps={F.auto_topic_request}
              />
              <div className="mt-4 flex gap-3">
                <button type="button" onClick={() => setShowAutomationSettings(false)} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                  {T.common.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAutoTopicUnrelatedIdx(draftUnrelatedIdx);
                    setAutoTopicRequest(draftRequest);
                    setShowAutomationSettings(false);
                  }}
                  className="flex-1 rounded-full px-4 py-2.5 font-bold text-white"
                  style={{ background: "var(--accent)" }}
                >
                  {T.common.save}
                </button>
              </div>
            </div>
          </div>
        )}

        {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
    </div>
  );
}
