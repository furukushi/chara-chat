import { clearHomeSnapshots } from "./list-snapshot";
import { useHistoryRange, useOlderMessages } from "./history-window";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { MobNarrationToggles, AutoTopicSheet, WebSearchInputNote } from "./auto-topic";
import { charMatchesFilter, CategoryFilterSelect } from "./categories";
import type { CategoryItem, CategoryFilter } from "./categories";
import { CellMenuPopover, popoverIcons, ActiveSettingBadges, buildAutoReviewBatches, GearIcon, AutoReviewResultButton, MessageReviewHistoryButton, AutoReviewResultSheet } from "./character-menu";
import type { PopoverAnchor, PopoverMenuItem } from "./character-menu";
import { FlavorSheet } from "./flavor";
import { useDraftRestore } from "./image-edit";
import { RegenBatchBar, RegenSheet, RegenHistorySheet, DeleteBatchSheet } from "./regen";
import type { RegenBatch } from "./regen";
import { ReviewPanel, ReviewHistorySheet, ConversationReviewHistorySheet } from "./review";
import { RenameSheet } from "./settings-form";
import { CharacterIconMenu } from "./character-icon-menu";
import { errMsg, FIELDS, sortCharactersBy, useLockBodyScroll, formatClock, loudBubbleClass, isTouchPrimary, CHAT_BOTTOM_PADDING, deviceKey } from "./shared";
import type { CharacterSettingsTarget, GroupState, CharacterItem } from "./shared";
import { groupIntoSegments, SegmentBand, NewMessageDivider, ExportSheet, ConfirmSheet, SheetHeader, TopActionBar } from "./sheets";
import { Avatar, CharacterCheckList, SelectedCharacterIcons, RequestBanner, TopicCard, CancelSendButton, DismissibleNotice, LoadingIndicator, SendAutoButton } from "./widgets";
import { ChatVoiceSettingsSheet, VoiceAllPlayBar, VoiceBatchBar, VoiceBubbleButton, useVoiceState, voiceSkeletonBatchIds } from "./voice";
import { AutoplayConfirmDialog, RevealBodyText, TypingIndicator, VoiceGeneratingBanner, useMessageReveal } from "./reveal";


// ------------------------------------------------------------------ group chat

/** なりきり設定シート: なりきるキャラの選択（未選択で解除）と、「なりきりキャラの台詞」の扱い（AIも演じる / 自分だけが演じる）を選ぶ。どちらを選んでも、発言したらAIは返信する。台詞の既定値は、なりきり未設定のグループでは「AIも演じる」。すでに保存済みのグループは保存値をそのまま初期値にし、「自分だけが演じる」を選んで保存した選択は変えない。「なりきらない」の下には「自分も会話に入る」: なりきりキャラ選択中は無効（なりきりが優先）で、ON の時は名前欄と「あなたの設定」欄も出る。項目はグループごとに保存される。 */
function RoleplaySheet({
  groupId,
  members,
  currentCharacterId,
  currentContinue,
  currentSelfJoin,
  currentSelfName,
  currentSelfProfile,
  onClose,
}: {
  groupId: number;
  members: GroupState["members"];
  currentCharacterId: number | null;
  currentContinue: boolean;
  currentSelfJoin: boolean;
  currentSelfName: string;
  currentSelfProfile: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<number | null>(currentCharacterId);
  // 既定値: なりきり未設定（currentCharacterId が null）のグループで
  // キャラを新たに選ぶ時は「AIも演じる」を既定にする。保存済みのグループは
  // 保存値 currentContinue をそのまま初期値にし、既存の選択を勝手に変えない。
  const [cont, setCont] = useState<boolean>(currentCharacterId == null ? true : currentContinue);
  // 「自分も会話に入る」一式: 保存値を初期値にする。
  const [selfJoin, setSelfJoin] = useState<boolean>(currentSelfJoin);
  const [selfName, setSelfName] = useState<string>(currentSelfName);
  const [selfProfile, setSelfProfile] = useState<string>(currentSelfProfile);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () =>
      await api.setGroupRoleplay({
        group_id: groupId,
        character_id: selected,
        continue_mode: cont,
        self_join: selfJoin,
        self_name: selfName.trim(),
        self_profile: selfProfile.trim(),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });
  // なりきりに選べるのは、キャラ本体が存在し、現在も参加しているキャラだけ
  // （元参加者は過去の発言の参照用に members へ含まれているだけ）。
  const presentMembers = members.filter((m) => m.present && m.in_group);
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.roleplay.title}>
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        <TopActionBar
          title={T.roleplay.title}
          leftLabel={T.common.cancel}
          onLeft={onClose}
          rightLabel={save.isPending ? T.common.saving : T.roleplay.apply}
          onRight={() => save.mutate()}
          rightDisabled={save.isPending}
          onClose={onClose}
        />
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.roleplay.description}
        </p>
        <p className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.roleplay.characterHeading}</p>
        <div className="mt-2 flex flex-col gap-1" role="radiogroup" aria-label={T.roleplay.characterHeading}>
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-2 py-1.5" style={{ background: selected === null ? "var(--accent-soft)" : "transparent" }}>
            <input
              type="radio"
              name="roleplay-character"
              checked={selected === null}
              onChange={() => setSelected(null)}
              aria-label={T.roleplay.noneAria}
              className="h-5 w-5 shrink-0"
            />
            <span className="font-bold" style={{ color: "var(--text)" }}>{T.roleplay.noneLabel}</span>
          </label>
          {/* 「自分も会話に入る」: 「なりきらない」の直下に置く。
              なりきりキャラを選んでいる間は無効（なりきりが優先）。ON の時
              だけ、名前欄を出す。 */}
          <div
            className="rounded-2xl px-2 py-1.5"
            style={{
              background: selfJoin && selected === null ? "var(--accent-soft)" : "transparent",
              opacity: selected !== null ? 0.5 : 1,
            }}
          >
            <label className="flex min-h-11 cursor-pointer items-center gap-3">
              <input
                type="checkbox"
                checked={selfJoin}
                disabled={selected !== null}
                onChange={(e) => setSelfJoin(e.target.checked)}
                aria-label={T.roleplay.selfJoinAria}
                className="h-5 w-5 shrink-0"
              />
              <span className="font-bold" style={{ color: "var(--text)" }}>{T.roleplay.selfJoinLabel}</span>
            </label>
            {selected !== null ? (
              <p className="pb-1 pl-8 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                {T.roleplay.selfJoinDisabledNote}
              </p>
            ) : selfJoin ? (
              <div className="pb-1.5 pl-8">
                <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                  {T.roleplay.selfJoinDesc}
                </p>
                <label className="mt-3 block text-sm font-bold" htmlFor="self-join-name" style={{ color: "var(--text)" }}>
                  {T.roleplay.selfNameLabel}
                </label>
                <input
                  id="self-join-name"
                  type="text"
                  {...FIELDS.setGroupRoleplay.self_name}
                  value={selfName}
                  onChange={(e) => setSelfName(e.target.value)}
                  placeholder={T.roleplay.selfNamePlaceholder}
                  className="mt-1.5 w-full rounded-2xl px-3 py-2 text-base"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
                <label className="mt-3 block text-sm font-bold" htmlFor="self-join-profile" style={{ color: "var(--text)" }}>
                  {T.roleplay.selfProfileLabel}
                </label>
                <input
                  id="self-join-profile"
                  type="text"
                  {...FIELDS.setGroupRoleplay.self_profile}
                  value={selfProfile}
                  onChange={(e) => setSelfProfile(e.target.value)}
                  placeholder={T.roleplay.selfProfilePlaceholder}
                  className="mt-1.5 w-full rounded-2xl px-3 py-2 text-base"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </div>
            ) : null}
          </div>
          {presentMembers.map((m) => (
            <label key={m.character_id} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl px-2 py-1.5" style={{ background: selected === m.character_id ? "var(--accent-soft)" : "transparent" }}>
              <input
                type="radio"
                name="roleplay-character"
                checked={selected === m.character_id}
                onChange={() => setSelected(m.character_id)}
                aria-label={T.roleplay.asAria(m.display_name)}
                className="h-5 w-5 shrink-0"
              />
              <Avatar imageUrl={m.image_url} name={m.display_name} themeColor={m.theme_color} size={36} />
              <span className="font-bold" style={{ color: "var(--text)" }}>{m.display_name}</span>
            </label>
          ))}
        </div>
        {selected !== null && (
          <>
            <p className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.roleplay.linesHeading}</p>
            <div className="mt-2 flex flex-col gap-1" role="radiogroup" aria-label={T.roleplay.linesHeading}>
              <label className="flex cursor-pointer items-start gap-3 rounded-2xl px-2 py-2" style={{ background: cont ? "var(--accent-soft)" : "transparent" }}>
                <input
                  type="radio"
                  name="roleplay-continue"
                  checked={cont}
                  onChange={() => setCont(true)}
                  aria-label={T.roleplay.aiAlsoLabel}
                  className="mt-0.5 h-5 w-5 shrink-0"
                />
                <span>
                  <span className="block font-bold" style={{ color: "var(--text)" }}>{T.roleplay.aiAlsoLabel}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.roleplay.aiAlsoDesc}</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3 rounded-2xl px-2 py-2" style={{ background: !cont ? "var(--accent-soft)" : "transparent" }}>
                <input
                  type="radio"
                  name="roleplay-continue"
                  checked={!cont}
                  onChange={() => setCont(false)}
                  aria-label={T.roleplay.selfOnlyLabel}
                  className="mt-0.5 h-5 w-5 shrink-0"
                />
                <span>
                  <span className="block font-bold" style={{ color: "var(--text)" }}>{T.roleplay.selfOnlyLabel}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.roleplay.selfOnlyDesc}</span>
                </span>
              </label>
            </div>
          </>
        )}
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
    </div>
  );
}

/** ゲージ共通の文言（友好度とトーンで同じ形）。 */
type GaugeTexts = {
  labels: Record<number, string>;
  meterAria: (level: number) => string;
  segmentAria: (level: number, label: string) => string;
  currentLabel: (level: number, label: string) => string;
};

/** ゲージメーター: 5本の段階バーでレベルを示す表示専用部品。
 * バーはレベル以下の段までアクセント色、それより上は薄色にする。 */
function GaugeMeter({ level, size = "md", texts }: { level: number; size?: "sm" | "md"; texts: GaugeTexts }) {
  const h = size === "sm" ? "h-2.5" : "h-3.5";
  return (
    <span className="flex items-end gap-1" role="img" aria-label={texts.meterAria(level)}>
      {[1, 2, 3, 4, 5].map((i) => (
        <span
          key={i}
          className={`${h} w-2 rounded-full`}
          style={{
            background: i <= level ? "var(--accent-bg)" : "var(--surface-alt)",
            border: "1px solid var(--border)",
            height: size === "sm" ? `${6 + i * 2}px` : `${8 + i * 2.5}px`,
          }}
        />
      ))}
    </span>
  );
}

/** 友好度メーター。 */
export function FriendlinessMeter({ level, size = "md" }: { level: number; size?: "sm" | "md" }) {
  return <GaugeMeter level={level} size={size} texts={T.friendliness} />;
}

/** トーンメーター: 友好度メーターと同じ見た目で、トーン用。 */
export function ToneMeter({ level, size = "md" }: { level: number; size?: "sm" | "md" }) {
  return <GaugeMeter level={level} size={size} texts={T.tone} />;
}

/** メンバー別ゲージの簡潔表示: キャラアイコンの横に
 * [友:3 ト:3] の形式で、そのメンバーの実効レベル（友好度・トーン）を並べる
 * 小さなバッジ。
 * グループ全体の表示（インジケーターやスライダー）は従来どおりで、この
 * バッジはメンバー別の表示にだけ使う。作成画面でまだ値が決まっていない
 * ゲージは "random" を渡し、「ランダム」と出す。
 * 値 3 は「未指定」として扱い、その項目は出さない:
 * 片方だけ 3 なら残る片方だけのバッジになり、両方 3（未設定で実効値が
 * 3 の場合を含む）ならバッジ自体を出さない。"random" は 3 ではないので
 * 常に出す。 */
export function MemberGaugeBadge({
  name,
  friendliness,
  tone,
}: {
  name: string;
  friendliness: number | "random";
  tone: number | "random";
}) {
  const showFriendliness = friendliness === "random" || friendliness !== 3;
  const showTone = tone === "random" || tone !== 3;
  if (!showFriendliness && !showTone) return null;
  const friendlinessText = friendliness === "random" ? T.friendliness.randomBadge : String(friendliness);
  const toneText = tone === "random" ? T.tone.randomBadge : String(tone);
  const parts: string[] = [];
  if (showFriendliness) {
    parts.push(
      friendliness === "random"
        ? T.memberGauge.friendlinessRandomPart
        : T.friendliness.segmentAria(friendliness, T.friendliness.labels[friendliness] ?? ""),
    );
  }
  if (showTone) {
    parts.push(
      tone === "random" ? T.memberGauge.toneRandomPart : T.tone.segmentAria(tone, T.tone.labels[tone] ?? ""),
    );
  }
  const badgeText =
    showFriendliness && showTone
      ? T.memberGauge.badge(friendlinessText, toneText)
      : showFriendliness
        ? T.memberGauge.badgeFriendlinessOnly(friendlinessText)
        : T.memberGauge.badgeToneOnly(toneText);
  return (
    <span
      className="shrink-0 text-xs font-bold whitespace-nowrap tabular-nums"
      style={{ color: "var(--dim)" }}
      role="img"
      aria-label={T.memberGauge.aria(name, parts)}
    >
      {badgeText}
    </span>
  );
}

/** ゲージスライダー: 番号を選ぶ形式ではなく、1〜5のゲージをスライドさせる
 * 形に統一した部品。全体レベル・メンバー別上書き・グループ作成画面の
 * 全てでこれを使う。現在値のラベル（例: 4 和やか）はスライダーの右に
 * 常時表示し、下には目盛り 1〜5 を出す。ラベルのバッジは固定幅で、
 * 文言が変わってもスライダー本体の長さは変わらない。 */
function GaugeSlider({
  value,
  onChange,
  ariaLabel,
  disabled = false,
  texts,
  isRandom = false,
  randomBadge = "",
}: {
  value: number;
  onChange: (level: number) => void;
  ariaLabel: string;
  disabled?: boolean;
  texts: GaugeTexts;
  // ランダム有効中: 値はまだ決まっていないため、現在値の
  // バッジには具体的な数字を出さず「ランダム」と出す。スライダーを手で
  // 動かすと onChange が呼ばれ、呼び出し側がランダムを解除してその値の
  // 固定に切り替える。
  isRandom?: boolean;
  randomBadge?: string;
}) {
  const currentText = isRandom ? randomBadge : texts.currentLabel(value, texts.labels[value] ?? "");
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={1}
          max={5}
          step={1}
          value={value}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-valuetext={isRandom ? randomBadge : texts.segmentAria(value, texts.labels[value] ?? "")}
          onChange={(e) => onChange(Number(e.target.value))}
          className="min-w-0 flex-1 disabled:opacity-50"
          style={{ accentColor: "var(--accent)" }}
        />
        {/* バッジは固定幅: ラベル文言（殺伐／和気あいあい／
            ややシリアス／ランダム等）の文字数で幅が変わると、flex-1 の
            スライダー本体の長さが値の変更のたびに揺れてしまう。最も長い
            ラベルが収まる幅で固定し、スライダーの長さを常に一定にする。
            幅は「3 ふつう(未指定)」（値3のラベル変更）が
            収まる w-32 にしてある。 */}
        <span
          className="w-32 shrink-0 overflow-hidden rounded-full px-2.5 py-1 text-center text-xs font-bold whitespace-nowrap"
          style={{ background: "var(--accent-soft)", color: "var(--text)" }}
        >
          {currentText}
        </span>
      </div>
      {/*目盛り行も入力行と
          同じ並び（本体＋見えないバッジの控え）にし、数字は本体の幅の中で
          つまみの中心位置（両端はつまみ幅の半分だけ内側）へ絶対配置する。 */}
      <div className="flex gap-3" aria-hidden="true">
        <div className="relative mt-0.5 h-4 min-w-0 flex-1">
          {[1, 2, 3, 4, 5].map((lv) => (
            <span
              key={lv}
              className="absolute top-0 -translate-x-1/2 text-[10px] leading-none font-bold"
              style={{ left: `calc(8px + (100% - 16px) * ${(lv - 1) / 4})`, color: "var(--dim)" }}
            >
              {lv}
            </span>
          ))}
        </div>
        <span className="invisible w-32 shrink-0 px-2.5 text-xs font-bold">{currentText}</span>
      </div>
    </div>
  );
}

/** 友好度スライダー。 */
export function FriendlinessSlider(props: {
  value: number;
  onChange: (level: number) => void;
  ariaLabel: string;
  disabled?: boolean;
  isRandom?: boolean;
}) {
  return <GaugeSlider {...props} texts={T.friendliness} randomBadge={T.friendliness.randomBadge} />;
}

/** トーンスライダー: 友好度スライダーと同じ操作感で、トーン用。 */
export function ToneSlider(props: {
  value: number;
  onChange: (level: number) => void;
  ariaLabel: string;
  disabled?: boolean;
  isRandom?: boolean;
}) {
  return <GaugeSlider {...props} texts={T.tone} randomBadge={T.tone.randomBadge} />;
}

/** オプション設定シート（グループ設定吹き出しの「オプション設定」から開く）。
 *  モブをオンにすると、生成の場面に応じて名前のない人々が会話に混じる
 *  ことがある。混じらないこともある。ナレーションは、会話の
 *  背景説明・場面転換・時間経過の説明が、誰の台詞でもない形で入ることがある。
 *  Web検索はここから取り出し、個人チャットと同じく設定吹き出しの単体項目で
 *  押した瞬間に切り替える形にした。保存時に
 *  web_search を渡さないため、このシートの保存でWeb検索設定は変わらない。 */
function GroupOptionsSheet({
  groupId,
  currentMobs,
  currentNarration,
  onClose,
}: {
  groupId: number;
  currentMobs: boolean;
  currentNarration: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [mobs, setMobs] = useState(currentMobs);
  const [narration, setNarration] = useState(currentNarration);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      await api.setGroupGuestMob({ group_id: groupId, allow_mobs: mobs, allow_narration: narration });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.groupOptions.title}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.groupOptions.title} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.groupOptions.intro}
        </p>
        <MobNarrationToggles
          containerClassName="mt-4 flex flex-col gap-2"
          variant="described"
          showSearch={false}
          value={{ mobs, narration }}
          onChange={(v) => { setMobs(v.mobs); setNarration(v.narration); }}
          labels={{
            mobs: T.groupOptions.mobLabel,
            narration: T.groupOptions.narrationLabel,
            mobsDesc: T.groupOptions.mobDesc,
            narrationDesc: T.groupOptions.narrationDesc,
          }}
        />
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
            style={{ background: "var(--accent-bg)" }}
          >
            {save.isPending ? T.common.saving : T.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 友好度設定シート: グループ設定
 * メニューの「友好度設定」から開く。全体レベル（共通スライダー、「保存する」で
 * 確定）とメンバー別上書き（各キャラのスライダー＋「未設定に戻す」、変更は
 * その場で保存）をここでまとめて扱う。実効レベル（上書き ?? 全体）も
 * メンバーごとに表示する。全体の編集中の値は、メンバー別の実効表示にも
 * 即時反映する（保存前のプレビューとして）。 */
function GroupFriendlinessSheet({
  groupId,
  currentFriendliness,
  members,
  onClose,
}: {
  groupId: number;
  currentFriendliness: number;
  members: GroupState["members"];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [friendliness, setFriendliness] = useState(currentFriendliness);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      if (friendliness !== currentFriendliness) {
        await api.setGroupFriendliness({ group_id: groupId, level: friendliness });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.friendliness.saveFailed)),
  });
  // メンバー別上書き: 現在の参加者だけが対象で、変更はその場で保存する
  // （全体レベルの保存ボタンとは独立。旧・参加者変更シート時代と同じ扱い）。
  const [overrides, setOverrides] = useState<Record<number, number | null>>(() => {
    const init: Record<number, number | null> = {};
    for (const m of members) init[m.character_id] = m.friendliness_override;
    return init;
  });
  const [memberError, setMemberError] = useState("");
  const overrideSave = useMutation({
    mutationFn: async (args: { characterId: number; override: number | null }) =>
      await api.setMemberFriendliness({ group_id: groupId, character_id: args.characterId, override: args.override }),
    onSuccess: () => {
      setMemberError("");
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
    },
    onError: (e) => setMemberError(errMsg(e, T.friendliness.saveFailed)),
  });
  const changeOverride = (characterId: number, next: number | null) => {
    setOverrides((prev) => ({ ...prev, [characterId]: next }));
    overrideSave.mutate({ characterId, override: next });
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.friendliness.sheetTitle}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.friendliness.sheetTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.friendliness.sheetDesc}
        </p>
        <div className="mt-4">
          <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.friendliness.overallHeading}</p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.friendliness.overallDesc}
          </p>
          <div className="mt-3">
            <FriendlinessSlider value={friendliness} onChange={setFriendliness} ariaLabel={T.friendliness.sheetOverallAria} />
          </div>
        </div>
        {members.length > 0 && (
          <div className="mt-5 border-t pt-4" style={{ borderColor: "var(--border)" }}>
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.friendliness.memberHeading}</p>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.friendliness.memberDesc}
            </p>
            <div className="mt-3 flex flex-col gap-4">
              {members.map((m) => {
                const ov = overrides[m.character_id] ?? null;
                const effective = ov ?? friendliness;
                return (
                  <div key={m.character_id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Avatar imageUrl={m.image_url} name={m.display_name} themeColor={m.theme_color} size={32} />
                      <span className="min-w-20 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{m.display_name}</span>
                      {/* 実効レベルはアイコン横の簡潔バッジ [友:3 ト:3] で出す。
トーン側はこのシートでは
                          変えられないため、開いた時点の実効レベルをそのまま使う。 */}
                      <MemberGaugeBadge name={m.display_name} friendliness={effective} tone={m.effective_tone} />
                    </div>
                    <div className="mt-1.5 flex items-center gap-2 pl-10">
                      <FriendlinessSlider
                        value={effective}
                        onChange={(lv) => changeOverride(m.character_id, lv)}
                        ariaLabel={T.friendliness.memberOverrideAria(m.display_name)}
                        disabled={overrideSave.isPending}
                      />
                    </div>
                    <div className="mt-1 flex items-center gap-2 pl-10">
                      {ov === null ? (
                        <span className="text-xs" style={{ color: "var(--dim)" }}>{T.friendliness.unsetState}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => changeOverride(m.character_id, null)}
                          disabled={overrideSave.isPending}
                          className="rounded-full px-3 py-1 text-xs font-bold disabled:opacity-50"
                          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                        >
                          {T.friendliness.unsetButton}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {memberError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{memberError}</p>}
          </div>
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
            style={{ background: "var(--accent-bg)" }}
          >
            {save.isPending ? T.common.saving : T.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 雰囲気設定シート: グループ設定メニューの「雰囲気設定」から
 * 開く、トーン（シリアス⇔コメディ）専用のシート。構成は友好度設定シートと
 * 対称で、全体レベル（共通スライダー、「保存する」で確定）とメンバー別
 * 上書き（各キャラのスライダー＋「未設定に戻す」、変更はその場で保存）を
 * ここでまとめて扱う。友好度とは完全に独立しており、このシートの操作は
 * 友好度には一切影響しない。「参加者を変える」画面や「オプション設定」には
 * トーンの操作は置かない（友好度と同じ方針）。 */
function GroupToneSheet({
  groupId,
  currentTone,
  members,
  onClose,
}: {
  groupId: number;
  currentTone: number;
  members: GroupState["members"];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [tone, setTone] = useState(currentTone);
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      if (tone !== currentTone) {
        await api.setGroupTone({ group_id: groupId, level: tone });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.tone.saveFailed)),
  });
  // メンバー別上書き: 現在の参加者だけが対象で、変更はその場で保存する
  // （全体レベルの保存ボタンとは独立。友好度設定シートと同じ扱い）。
  const [overrides, setOverrides] = useState<Record<number, number | null>>(() => {
    const init: Record<number, number | null> = {};
    for (const m of members) init[m.character_id] = m.tone_override;
    return init;
  });
  const [memberError, setMemberError] = useState("");
  const overrideSave = useMutation({
    mutationFn: async (args: { characterId: number; override: number | null }) =>
      await api.setMemberTone({ group_id: groupId, character_id: args.characterId, override: args.override }),
    onSuccess: () => {
      setMemberError("");
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
    },
    onError: (e) => setMemberError(errMsg(e, T.tone.saveFailed)),
  });
  const changeOverride = (characterId: number, next: number | null) => {
    setOverrides((prev) => ({ ...prev, [characterId]: next }));
    overrideSave.mutate({ characterId, override: next });
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.tone.sheetTitle}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.tone.sheetTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.tone.sheetDesc}
        </p>
        <div className="mt-4">
          <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.tone.overallHeading}</p>
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.tone.overallDesc}
          </p>
          <div className="mt-3">
            <ToneSlider value={tone} onChange={setTone} ariaLabel={T.tone.sheetOverallAria} />
          </div>
        </div>
        {members.length > 0 && (
          <div className="mt-5 border-t pt-4" style={{ borderColor: "var(--border)" }}>
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.tone.memberHeading}</p>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.tone.memberDesc}
            </p>
            <div className="mt-3 flex flex-col gap-4">
              {members.map((m) => {
                const ov = overrides[m.character_id] ?? null;
                const effective = ov ?? tone;
                return (
                  <div key={m.character_id}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Avatar imageUrl={m.image_url} name={m.display_name} themeColor={m.theme_color} size={32} />
                      <span className="min-w-20 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{m.display_name}</span>
                      {/* 実効レベルはアイコン横の簡潔バッジ [友:3 ト:3] で出す。
友好度側はこのシートでは
                          変えられないため、開いた時点の実効レベルをそのまま使う。 */}
                      <MemberGaugeBadge name={m.display_name} friendliness={m.effective_friendliness} tone={effective} />
                    </div>
                    <div className="mt-1.5 flex items-center gap-2 pl-10">
                      <ToneSlider
                        value={effective}
                        onChange={(lv) => changeOverride(m.character_id, lv)}
                        ariaLabel={T.tone.memberOverrideAria(m.display_name)}
                        disabled={overrideSave.isPending}
                      />
                    </div>
                    <div className="mt-1 flex items-center gap-2 pl-10">
                      {ov === null ? (
                        <span className="text-xs" style={{ color: "var(--dim)" }}>{T.tone.unsetState}</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => changeOverride(m.character_id, null)}
                          disabled={overrideSave.isPending}
                          className="rounded-full px-3 py-1 text-xs font-bold disabled:opacity-50"
                          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                        >
                          {T.tone.unsetButton}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {memberError && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{memberError}</p>}
          </div>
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
            style={{ background: "var(--accent-bg)" }}
          >
            {save.isPending ? T.common.saving : T.common.save}
          </button>
        </div>
      </div>
    </div>
  );
}

/** グループ名の変更シート。参加者・会話履歴には影響しない。「名前はおまかせ」の
 * チェックもここで切り替え、おまかせ中は返信のたびに要約タイトルで名前が
 * 代入され直す。 */
function RenameGroupSheet({ groupId, currentName, currentAutoTitle, onClose }: { groupId: number; currentName: string; currentAutoTitle: boolean; onClose: () => void }) {
  const [autoTitle, setAutoTitle] = useState(currentAutoTitle);
  return (
    <RenameSheet
      texts={T.renameGroup}
      inputId="rename-group-name"
      fieldProps={FIELDS.renameGroup.name}
      currentName={currentName}
      onSave={async (v) => await api.renameGroup({ group_id: groupId, name: v, auto_title: autoTitle })}
      invalidateKeys={[["group", groupId], ["home"]]}
      onClose={onClose}
      extraChanged={autoTitle !== currentAutoTitle}
      inputDisabled={autoTitle}
      extra={
        <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
          <input
            type="checkbox"
            checked={autoTitle}
            onChange={(e) => setAutoTitle(e.target.checked)}
            aria-label={T.renameGroup.autoTitleLabel}
            className="mt-0.5 h-5 w-5 shrink-0"
          />
          <span>
            <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.renameGroup.autoTitleLabel}</span>
            <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.renameGroup.autoTitleDesc}</span>
          </span>
        </label>
      }
    />
  );
}

/** 参加者の変更シート。1〜8人の間で増減できる（1人だけでも保存できる）。なりきり中のキャラを外すと、なりきりは解除される（サーバ側でも未選択に戻す）。 */
function GroupMembersSheet({
  groupId,
  currentMemberIds,
  roleplayMember,
  onClose,
}: {
  groupId: number;
  currentMemberIds: number[];
  roleplayMember: { character_id: number; display_name: string } | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.listHome({ device_key: deviceKey() }) });
  // シートを開いた時点の参加者を固定する。開いた後にチェックを付け外ししても
  // 並び順はこの集合で決まり、その場では変わらない。
  const [initialMemberIds] = useState<ReadonlySet<number>>(() => new Set(currentMemberIds));
  const [selected, setSelected] = useState<number[]>(currentMemberIds);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const save = useMutation({
    mutationFn: async () => await api.updateGroupMembers({ group_id: groupId, character_ids: selected }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
      if (r.roleplay_cleared) {
        setNotice(T.groupMembers.roleplayClearedNotice);
        // 解除されたことが分かるよう、通知を見せてから閉じられるようにする。
        setTimeout(onClose, 1200);
      } else {
        onClose();
      }
    },
    onError: (e) => setError(errMsg(e, T.common.changeFailed)),
  });
  const toggle = (id: number) => {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 8) { setError(T.createGroup.maxMembersError); return prev; }
      setError("");
      return [...prev, id];
    });
  };
  const characters: CharacterItem[] = home.data?.characters ?? [];
  const categories: CategoryItem[] = home.data?.categories ?? [];
  // シート内のカテゴリ絞り込み（階層対応 ）: グループ作成シートと機能を合わせる。
  // "all" = 未指定（全員）/ "none" = 未分類のみ / 数値 = そのカテゴリ（子孫カテゴリを含む）。
  // 並びは一覧側の設定に関わらず常に五十音順だが、シートを開いた時点で参加している
  // キャラを先に並べ、その後に非参加者を並べる（それぞれの中は五十音順）。
  // 順序は開いた時点の参加者（initialMemberIds）で固定し、チェックの付け外しでは
  // 変わらない。カテゴリで絞り込んだ時もこの優先順位を保つ。絞り込みで隠れた
  // キャラの選択は保持する。
  const [catFilter, setCatFilter] = useState<CategoryFilter>("all");
  const gojuonCharacters = sortCharactersBy(
    characters.filter((c) => charMatchesFilter(c, categories, catFilter)),
    "gojuon",
  );
  const visibleCharacters = [
    ...gojuonCharacters.filter((c) => initialMemberIds.has(c.id)),
    ...gojuonCharacters.filter((c) => !initialMemberIds.has(c.id)),
  ];
  const selectedCharacters = selected
    .map((id) => characters.find((c) => c.id === id))
    .filter((c): c is CharacterItem => c != null);
  const roleplayRemoved = roleplayMember != null && !selected.includes(roleplayMember.character_id);
  const submit = () => {
    if (selected.length < 1) { setError(T.groupMembers.minMembersError); return; }
    if (selected.length > 8) { setError(T.groupMembers.overMembersError); return; }
    setError("");
    save.mutate();
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.groupMembers.title}>
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        <TopActionBar
          title={T.groupMembers.title}
          stepLabel={T.common.stepCharacters}
          leftLabel={T.common.cancel}
          onLeft={onClose}
          rightLabel={save.isPending ? T.common.saving : T.common.change}
          onRight={submit}
          rightDisabled={save.isPending || selected.length < 1}
          onClose={onClose}
        />
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.groupMembers.description}
          </p>
          <p className="mt-3 text-sm font-bold" style={{ color: "var(--text)" }}>{T.groupMembers.membersHeading(selected.length)}</p>
          <SelectedCharacterIcons characters={selectedCharacters} />
          {categories.length > 0 && (
            <div className="mt-3 flex flex-nowrap items-center gap-2">
              <CategoryFilterSelect id="group-members-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
              <span className="shrink-0 text-xs whitespace-nowrap" style={{ color: "var(--dim)" }}>{T.common.selectedCount(selected.length)}</span>
            </div>
          )}
          {home.isPending && <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
          {home.error && (
            <div className="mt-2">
              <p className="text-sm" style={{ color: "var(--danger)" }}>{T.groupMembers.charactersLoadFailed}</p>
              <button type="button" onClick={() => home.refetch()} className="mt-2 rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                {T.common.reload}
              </button>
            </div>
          )}
          <CharacterCheckList
            characters={visibleCharacters}
            selected={selected}
            onToggle={toggle}
            ariaLabel={(c) => T.createGroup.joinAria(c.display_name)}
            badge={(c) => (currentMemberIds.includes(c.id) ? <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--surface-alt)", color: "var(--dim)" }}>{T.groupMembers.inGroupBadge}</span> : null)}
            showEmpty={!home.isPending}
          />
          {roleplayRemoved && roleplayMember && (
            <p className="mt-3 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--danger)" }} role="alert">
              {T.groupMembers.roleplayRemovedWarning(roleplayMember.display_name)}
            </p>
          )}
          {notice && (
            <p className="mt-3 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
              {notice}
            </p>
          )}
          {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
    </div>
  );
}

/** グループチャットの入力欄。文字入力のたびに発言一覧全体が再描画されないよう
 *  draft 状態をここへ閉じ込める。 */
function GroupComposer({
  serverDraft,
  clearSignal,
  restoredDraft,
  waiting,
  voiceWithheld,
  topicPending,
  topicBusy,
  postBusy,
  roleplayName,
  selfJoin,
  onTopic,
  onSubmit,
  onError,
}: {
  serverDraft: { body: string; fail_reason: string } | null | undefined;
  clearSignal: number;
  restoredDraft: { seq: number; text: string } | null;
  waiting: boolean;
  voiceWithheld: boolean;
  topicPending: boolean;
  topicBusy: boolean;
  postBusy: boolean;
  roleplayName: string | null;
  selfJoin: boolean;
  onTopic: () => void;
  onSubmit: (body: string) => void;
  onError: (msg: string) => void;
}) {
  const [draft, setDraft] = useState("");
  useDraftRestore(serverDraft, setDraft);
  useEffect(() => {
    if (clearSignal > 0) setDraft("");
  }, [clearSignal]);
  useEffect(() => {
    if (restoredDraft) {
      setDraft((prev) => (prev.trim() ? `${restoredDraft.text}\n${prev}` : restoredDraft.text));
    }
  }, [restoredDraft]);
  const submitDraft = () => {
    if (postBusy) return;
    if (waiting) { onError(T.group.waitingError); return; }
    if (voiceWithheld) { onError(T.group.voiceWaitingError); return; }
    if (!draft.trim()) { onError(roleplayName != null ? T.group.emptySpeechError : T.group.emptyTopicError); return; }
    onSubmit(draft.trim());
  };
  // 投稿ボタンは、未入力で投稿可能な時だけ「自動」ボタンになる
  // （生成中など投稿できない時は投稿ボタンのまま無効表示）。
  // 何か入力されると投稿ボタンへ戻る。自動の間、議題の投下待ち・
  // 送信中は押せない（入力すれば投稿ボタンとして使える）。
  const sendable = !postBusy && !waiting && !voiceWithheld;
  const autoMode = draft === "" && sendable;
  return (
    <div className="flex items-end gap-2 pb-2">
      <label className="sr-only" htmlFor="group-input">{T.group.inputLabel}</label>
      <textarea
        id="group-input"
        {...FIELDS.postGroupPrompt.body}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // PC では Enter で投稿、Shift+Enter で改行。スマホでは Enter は
          // 改行（既定動作）にし、投稿は投稿ボタンで行う。日本語入力の
          // 変換確定 Enter では投稿しない。「自動」の間は Enter では
          // 何も起きない（自動はボタンを押した時だけ）。
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isTouchPrimary()) {
            e.preventDefault();
            if (!autoMode) submitDraft();
          }
        }}
        rows={2}
        placeholder={
          waiting
            ? T.group.waitingPlaceholder
            : voiceWithheld
              ? T.group.voiceWaitingPlaceholder
              : roleplayName
                ? T.group.roleplayPlaceholder(roleplayName)
                : selfJoin
                  ? T.group.selfJoinPlaceholder
                  : T.group.inputPlaceholder
        }
        className="min-w-0 flex-1 rounded-3xl px-4 py-2.5 text-base"
        style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
      />
      <SendAutoButton
        auto={autoMode}
        sendLabel={roleplayName ? T.group.speak : T.group.post}
        disabled={autoMode ? topicPending || topicBusy : !sendable}
        onAuto={onTopic}
        onSend={submitDraft}
      />
    </div>
  );
}

export function GroupView({ groupId, unreadFromSeq, back }: { groupId: number; unreadFromSeq: number | null; back: () => void }) {
  const queryClient = useQueryClient();
  useLockBodyScroll();
  const range = useHistoryRange();
  const state = useQuery({
    queryKey: ["group", groupId],
    queryFn: () => api.getGroupState({ ...range.current, group_id: groupId, device_key: deviceKey() }),
    // 返信の到着はサーバ側の無効化ではなく定期再取得で拾う
    // （無効化のたびに再読み込みされる症状のため）。返信待ちと
    // 音声自動生成の表示保留中は短くする。
    refetchInterval: (q) => {
      const data = q.state.data;
      const r = data?.request;
      if (data && data.voice_withheld_message_ids.length > 0) return 3000;
      return r && (r.status === "pending" || r.status === "processing") ? 5000 : 10000;
    },
    staleTime: 5000,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const [clearSignal, setClearSignal] = useState(0);
  const [restoredDraft, setRestoredDraft] = useState<{ seq: number; text: string } | null>(null);
  const [sendError, setSendError] = useState("");
  const [topicError, setTopicError] = useState("");
  const [cancelNotice, setCancelNotice] = useState("");
  const [confirm, setConfirm] = useState<"delete" | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [showRoleplay, setShowRoleplay] = useState(false);
  // 設定吹き出し: 開いている間だけ「設定」ボタンの位置を持つ。
  const [groupMenuAnchor, setGroupMenuAnchor] = useState<PopoverAnchor | null>(null);
  const [showRenameGroup, setShowRenameGroup] = useState(false);
  const [showEditMembers, setShowEditMembers] = useState(false);
  const [showFriendliness, setShowFriendliness] = useState(false);
  const [showTone, setShowTone] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [showFlavors, setShowFlavors] = useState(false);
  const [showGroupAutoTopic, setShowGroupAutoTopic] = useState(false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const voice = useVoiceState("group", groupId, state.data?.messages[0]?.seq);
  const [reviewMode, setReviewMode] = useState(false);
  const [selectedReviewId, setSelectedReviewId] = useState<number | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [reviewNotice, setReviewNotice] = useState("");
  const [historyChar, setHistoryChar] = useState<{ id: number; name: string } | null>(null);
  // キャラのアイコン（参加者チップ・発言）のタップで開く設定吹き出し
  // （個人タブの「⋯」と同じ項目で、削除だけ省く）。同じアイコンを
  // もう一度タップすると閉じる。削除済みキャラと登録の無いモブ
  // （過去のゲスト発言を含む）は設定が無いため開かない。
  const [iconMenu, setIconMenu] = useState<{
    character: { id: number; display_name: string; image_url: string | null };
    anchor: PopoverAnchor;
    anchorId: string;
  } | null>(null);
  const toggleIconMenu =
    (character: { id: number; display_name: string; image_url: string | null }, anchorId: string) =>
    (anchor: PopoverAnchor) =>
      setIconMenu((prev) => (prev?.anchorId === anchorId ? null : { character, anchor, anchorId }));
  // 吹き出し下のボタンから開く、発言ごとのレビュー履歴シートの対象発言。
  const [reviewMessageId, setReviewMessageId] = useState<number | null>(null);
  // 再生成シート（作成／履歴）の対象バッチ。
  const [regenSheet, setRegenSheet] = useState<{ mode: "create" | "history"; requestId: number } | null>(null);
  // バッチ削除の確認ダイアログの対象と、削除範囲の件数（表示用に押下時点で数える）。
  const [deleteSheet, setDeleteSheet] = useState<{ requestId: number; messageCount: number; batchCount: number; hasActive: boolean } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const older = useOlderMessages(range, scrollRef, state.data, state.isFetching, state.refetch);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const initialScrollDoneRef = useRef(false);
  const prevMsgCountRef = useRef(0);

  // レビューモードはグループごとにサーバへ保持される（1対1と同じ仕組み）。
  // 初回の状態取得で保持値を取り込み、切り替えのたびに setReviewMode で保存する。
  const reviewModeInitRef = useRef(false);
  useEffect(() => {
    if (state.data && !reviewModeInitRef.current) {
      reviewModeInitRef.current = true;
      setReviewMode(state.data.review_mode);
    }
  }, [state.data]);
  const reviewModeSave = useMutation({
    mutationFn: async (v: boolean) => await api.setReviewMode({ target_kind: "group", target_id: groupId, review_mode: v }),
    onError: () => {
      // 保存できなかったら、表示も元の状態へ戻す。
      setReviewMode((v) => !v);
      setSendError(T.review.reviewModeSaveFailed);
    },
  });
  const toggleReviewMode = () => {
    const next = !reviewMode;
    setReviewMode(next);
    setSelectedReviewId(null);
    setReviewError("");
    reviewModeSave.mutate(next);
  };

  const post = useMutation({
    mutationFn: async (body: string) => await api.postGroupPrompt({ group_id: groupId, body }),
    onSuccess: () => {
      setClearSignal((n) => n + 1);
      setSendError("");
      setCancelNotice("");
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.sendFailed)),
  });
  // 「自動」ボタン: 1対1と同じく、押すと議題の仲介が
  // 起動し、少し遅れて議題が投稿され、掛け合い生成が始まる。
  const topic = useMutation({
    mutationFn: async () => await api.requestTopic({ target_kind: "group", target_id: groupId }),
    onSuccess: () => {
      setTopicError("");
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
    },
    onError: (e) => setTopicError(errMsg(e, T.autoTopic.postFailed)),
  });
  const cancelSend = useMutation({
    mutationFn: async () => await api.cancelPendingSend({ target_kind: "group", target_id: groupId }),
    onSuccess: (res) => {
      if (res.cancelled) {
        // 取り消した文章を入力欄へ戻す。入力途中の文章があれば、その前に連結する。
        setRestoredDraft((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: res.restored_text }));
        setSendError("");
        setCancelNotice(T.chat.cancelDoneNotice);
      } else {
        setCancelNotice(T.chat.cancelTooLateNotice);
      }
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.cancelFailed)),
  });
  // 履歴の使用設定の切り替え。上部タブのタップで即時に切り替える。
  // 「使わない」へ切り替えた時点でサーバ側が境界と新しい区間を記録する。
  const historyToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setUseHistory({ target_kind: "group", target_id: groupId, use_history: v }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.historyChangeFailed)),
  });
  const del = useMutation({
    mutationFn: async () => await api.deleteGroup({ group_id: groupId }),
    onSuccess: () => {
      clearHomeSnapshots();
      queryClient.invalidateQueries({ queryKey: ["home"] });
      back();
    },
  });
  // お気に入りの登録／解除: グループ設定メニューから切り替える。
  const favoriteToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setFavorite({ target_kind: "group", target_id: groupId, is_favorite: v }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.favorite.saveFailed)),
  });
  // Web検索の切り替え: オプション設定から
  // 取り出し、個人チャットと同じく設定吹き出しの単体項目で押した瞬間に
  // ON/OFF を切り替える。入力欄の表示もその場で追随するようキャッシュを
  // 先に書き換え（楽観更新）、保存に失敗したら元へ戻して知らせる。
  const webSearchToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setWebSearch({ target_kind: "group", target_id: groupId, web_search_enabled: v }),
    onMutate: async (v) => {
      await queryClient.cancelQueries({ queryKey: ["group", groupId] });
      const prev = queryClient.getQueryData<GroupState>(["group", groupId]);
      queryClient.setQueryData<GroupState>(["group", groupId], (old) =>
        old ? { ...old, web_search_enabled: v } : old,
      );
      return { prev };
    },
    onError: (e, _v, context) => {
      if (context?.prev) queryClient.setQueryData<GroupState>(["group", groupId], context.prev);
      setSendError(errMsg(e, T.webSearch.saveFailed));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  const submitReview = useMutation({
    mutationFn: async (args: { message_id: number; feedback: string; verdict: "good" | "bad" }) =>
      await api.submitReview({ target_kind: "group", target_id: groupId, message_id: args.message_id, feedback: args.feedback, verdict: args.verdict }),
    onSuccess: (_res, args) => {
      setSelectedReviewId(null);
      setReviewError("");
      setReviewNotice(args.verdict === "good" ? T.review.goodRegisteredNotice : T.review.registeredNotice);
      queryClient.invalidateQueries({ queryKey: ["reviewHistory"] });
      // 一覧上部の進行中セル（レビュー中）へすぐ反映する。
      queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
    },
    onError: (e) => setReviewError(errMsg(e, T.review.submitFailed)),
  });

  const data: GroupState | undefined = state.data;
  const req = data?.request;
  // 失敗バナーは×ボタンか投稿でだけ消える。閉じた直後は再取得前でも
  // 消えたままにするため、閉じたリクエストIDを控える。
  const [dismissedFailureId, setDismissedFailureId] = useState<number | null>(null);
  const dismissFailure = useMutation({
    mutationFn: async (requestId: number) =>
      await api.dismissRequestFailure({ target_kind: "group", target_id: groupId, request_id: requestId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  const dismissCurrentFailure = () => {
    if (req?.status === "failed" && req.request_id != null) {
      setDismissedFailureId(req.request_id);
      dismissFailure.mutate(req.request_id);
    }
  };
  const groupSegments = groupIntoSegments(data?.messages ?? []);
  // SE再生の刻み（区切り記号の後はSE間隔の3倍・文字送り表示）と読み上げ再生の文字送り（約54ms間隔）用に本文を引く。
  const voiceBodies = new Map((data?.messages ?? []).map((m) => [m.id, m.body]));
  // 音声状態が届くまでの間、再生ボタンが出る見込みの吹き出し・
  // 連続再生バーはスケルトンで同じ大きさの枠を確保し、ボタンが
  // 遅れて出てもスクロール位置がずれないようにする。
  const voiceButtonIds = new Set(data?.voice_button_message_ids ?? []);
  const voiceLoading = voice.query.isPending;
  const voiceSkeletonBatches = voiceSkeletonBatchIds(
    (data?.messages ?? []).map((m) => ({
      id: m.id,
      requestId: m.request_id,
      selfTyped:
        (m.kind === "user" && !m.ai_authored && !m.is_topic) ||
        (m.kind === "character" && m.user_authored),
    })),
    voiceButtonIds,
  );
  // 自動レビュー: 1対1と同じく、その回の生成バッチの最後の発言の後ろに
  // 「レビュー結果」ボタンを置く（表示はその回に自動レビューが走ったか
  // どうかだけで決まり、現在の ON/OFF には連動しない）。
  const [autoReviewRequestId, setAutoReviewRequestId] = useState<number | null>(null);
  const { map: autoReviewMap, batchEndIds: autoReviewBatchEndIds } = buildAutoReviewBatches(
    data?.messages ?? [],
    data?.auto_reviews ?? [],
  );
  // レビュー対象になった発言の集合。その発言の吹き出しの下にだけ
  // 「レビュー履歴」ボタンを出す（ヘッダーには出さない）。
  const reviewedMessageIds = new Set(data?.reviewed_message_ids ?? []);
  // 再生成: バッチ（request_id が同じ生成発言の並び）の先頭
  // 発言のID集合と、バッチごとの再生成情報。生成発言は kind が user 以外で
  // request_id を持つ発言。レビューモードの時だけ先頭発言の上にボタンを出す。
  const groupRegenBatchMap = new Map((data?.regen_batches ?? []).map((b) => [b.request_id, b]));
  const groupRegenStartIds = new Set<number>();
  (data?.messages ?? []).forEach((m, i, arr) => {
    if (m.kind !== "user" && m.request_id != null) {
      const prev = arr[i - 1];
      if (!prev || prev.kind === "user" || prev.request_id !== m.request_id) groupRegenStartIds.add(m.id);
    }
  });
  const groupRegenBarByMsgId = new Map<number, RegenBatch>();
  for (const m of data?.messages ?? []) {
    if (m.request_id != null && groupRegenStartIds.has(m.id)) {
      const b = groupRegenBatchMap.get(m.request_id);
      if (b && (b.can_regenerate || b.has_history)) groupRegenBarByMsgId.set(m.id, b);
    }
  }

  // 返信待ち（pending / 生成中）の間は投稿できない。取り消しボタンは
  // 生成が始まる前（pending の間）だけ出す。対象は、未返信の話題がある時は
  // その最後の話題、なりきり発言への返信待ちの時は最後のなりきり発言。
  const waiting = req?.status === "pending" || req?.status === "processing";
  // 自動生成（auto）の開始待ちは送信取り消しの対象外。
  const canCancel = req?.status === "pending" && req.origin !== "auto";
  // AIが書いた利用者の続き発言（ai_authored）は送信取り消しの対象に含めない
  // （サーバ側の未返信数も続き発言を数えていないため、末尾からの切り出しが
  // 利用者自身の発言にだけ当たるよう、ここでも除外する）。
  const groupUserMsgs = (data?.messages ?? []).filter((m) => m.kind === "user" && !m.ai_authored);
  const unrepliedMsgs = canCancel && req.unreplied_count > 0 ? groupUserMsgs.slice(-req.unreplied_count) : [];
  const roleplayMsgs = (data?.messages ?? []).filter((m) => m.user_authored);
  const cancelTargetId =
    unrepliedMsgs.length
      ? unrepliedMsgs[unrepliedMsgs.length - 1]!.id
      : canCancel && roleplayMsgs.length
        ? roleplayMsgs[roleplayMsgs.length - 1]!.id
        : null;

  const dissolved = data?.group.status === "dissolved";
  const memberById = new Map((data?.members ?? []).map((m) => [m.character_id, m]));
  // 再生中セル（画面下）へ出す対象チャット。
  // アイコンは現在の参加キャラを一覧と同じく最大3人分重ねる。
  const voiceChatInfo = data
    ? {
        name: data.group.name || T.group.fallbackName,
        target: { kind: "group" as const, groupId },
        icons: data.members
          .filter((m) => m.in_group)
          .slice(0, 3)
          .map((m) => ({
            imageUrl: m.image_url,
            name: m.display_name,
            themeColor: m.theme_color,
          })),
      }
    : undefined;
  // 新着の表示制御（自動再生・高速文字送り・登場アニメーション）。
  // 自分のテキストとなりきり発言は届いた時点で出し、返信の自動再生の
  // 先頭に含める。AIが書いた利用者の続き発言は生成分として扱う。
  const revealMessages = useMemo(
    () =>
      (data?.messages ?? []).map((m) => ({
        id: m.id,
        seq: m.seq,
        body: m.body,
        requestId: m.request_id,
        selfTyped:
          (m.kind === "user" && !m.ai_authored && !m.is_topic) ||
          (m.kind === "character" && m.user_authored),
        topic: m.kind === "user" && m.is_topic,
      })),
    [data?.messages],
  );
  const refetchVoice = useCallback(() => {
    void voice.query.refetch({ cancelRefetch: false });
  }, [voice.query]);
  const refetchState = useCallback(() => {
    void state.refetch({ cancelRefetch: false });
  }, [state]);
  const reveal = useMessageReveal({
    targetKind: "group",
    targetId: groupId,
    messagesLoaded: !!data && state.isFetchedAfterMount,
    messages: revealMessages,
    unreadFromSeq: state.isFetchedAfterMount ? data?.first_unread_seq ?? null : unreadFromSeq,
    serverEligible: data?.voice_autoplay_eligible,
    serverWithheldIds: data?.voice_withheld_message_ids ?? [],
    serverWithheldRequestIds: data?.voice_withheld_request_ids ?? [],
    refetchState,
    voiceData: voice.data,
    voiceByMessage: voice.byMessage,
    voiceUpdatedAt: voice.query.isFetchedAfterMount ? voice.query.dataUpdatedAt : 0,
    voiceError: voice.query.isError,
    refetchVoice,
    chatInfo: voiceChatInfo,
    requestProcessing: req?.status === "processing",
  });
  const { hiddenIds, enteringIds, showTyping, voiceGenerating, voiceWithheld, visibleCount, visibleUptoSeq } = reveal;
  const handleSubmitPrompt = (body: string) => {
    // 投稿したら失敗バナーは消える（×ボタンと同じ扱い）。
    dismissCurrentFailure();
    post.mutate(body);
  };
  // 1対1と同様、開いている間に見えた発言まで既読を明示する。
  // 音声自動生成中で伏せている返信は既読にしない。
  const markGroupRead = useMutation({
    mutationFn: async (uptoSeq: number) =>
      await api.markGroupRead({ group_id: groupId, upto_seq: uptoSeq }),
  });
  const markedGroupSeqRef = useRef(0);
  const markGroupReadMutate = markGroupRead.mutate;
  useEffect(() => {
    if (visibleUptoSeq > markedGroupSeqRef.current) {
      markedGroupSeqRef.current = visibleUptoSeq;
      markGroupReadMutate(visibleUptoSeq);
    }
  }, [visibleUptoSeq, markGroupReadMutate]);
  const newestVisibleSeq = useMemo(() => {
    let max = 0;
    for (const m of data?.messages ?? []) {
      if (!reveal.hiddenIds.has(m.id) && m.seq > max) max = m.seq;
    }
    return max;
  }, [data?.messages, reveal.hiddenIds]);
  const prevNewestSeqRef = useRef(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !state.data) return;
    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      prevMsgCountRef.current = visibleCount;
      prevNewestSeqRef.current = newestVisibleSeq;
      if (unreadFromSeq != null && dividerRef.current) {
        const target = dividerRef.current;
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop += delta - (el.clientHeight - target.clientHeight) / 2;
        return;
      }
      el.scrollTop = el.scrollHeight;
      return;
    }
    const grewAtBottom = newestVisibleSeq > prevNewestSeqRef.current;
    prevMsgCountRef.current = visibleCount;
    prevNewestSeqRef.current = newestVisibleSeq;
    if (grewAtBottom || showTyping) {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [visibleCount, newestVisibleSeq, showTyping, state.data, unreadFromSeq]);
  // なりきり中のキャラ（未設定・削除済みの場合は null）。
  const roleplayMember =
    data && data.roleplay_character_id != null ? memberById.get(data.roleplay_character_id) ?? null : null;
  // 名前タグ: 「自分も会話に入る」が有効で参加名が設定されて
  // いる時、利用者の発言（自分で入力した発言と、AIが考えた続き発言の両方）
  // の吹き出しの上に参加名を小さく出す。判定は表示時点のグループ設定で行う
  // （発言ごとに当時の設定は保持していない）。なりきり中は利用者の発言が
  // なりきりキャラの発言としてキャラ名つきで表示されるため対象外で、
  // 参加名が空の時も出さない。
  const selfNameTag =
    data && data.self_join && data.roleplay_character_id == null && data.self_name.trim() !== ""
      ? data.self_name
      : null;
  const selectedReviewMsg = data?.messages.find((m) => m.id === selectedReviewId && m.kind === "character") ?? null;

  return (
    <div
      className="fixed right-0 left-0 mx-auto flex w-full max-w-2xl flex-col"
      style={{ top: "var(--header-height, 0px)", bottom: 0, background: "var(--bg)" }}
    >
      <header className="shrink-0 px-3 pt-safe pb-2" style={{ background: "var(--bg)" }}>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={back} aria-label={T.common.backToList} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
            ←
          </button>
          <h2 className="font-display min-w-24 flex-1 truncate text-lg font-black" style={{ color: "var(--text)" }}>{data?.group.name ?? T.group.fallbackName}</h2>
          {data && (
            <button
              type="button"
              onClick={(e) => {
                if (groupMenuAnchor) {
                  setGroupMenuAnchor(null);
                } else {
                  const r = e.currentTarget.getBoundingClientRect();
                  setGroupMenuAnchor({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
                }
              }}
              data-cell-menu-anchor="group-settings"
              aria-haspopup="menu"
              aria-expanded={groupMenuAnchor != null}
              aria-label={T.group.settingsAria}
              className="flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold"
              style={{ background: "var(--surface)", color: "var(--dim)" }}
            >
              <GearIcon />
              {T.group.settings}
            </button>
          )}
          {/*自動設定・
              フレーバーは設定されている場合だけ「自動」「フレーバー：N」
              と表示する。 */}
          {data && (
            <ActiveSettingBadges autoEnabled={data.auto_topic_enabled} flavorCount={data.flavors.length} />
          )}
          {data && data.group.status === "active" && (
            <button
              type="button"
              onClick={() => setShowRoleplay(true)}
              aria-pressed={data.roleplay_character_id != null}
              className="rounded-full px-3 py-1.5 text-xs font-bold"
              style={
                data.roleplay_character_id != null
                  ? { background: "var(--accent-bg)", color: "#fff" }
                  : { background: "var(--surface)", color: "var(--dim)" }
              }
            >
              {T.group.roleplayButton}
            </button>
          )}
        </div>
        {data && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {/* 参加者一覧には現在の参加者だけを出す。元参加者は
                members に過去発言の名前・画像の参照用として含まれているだけで、
                ここには表示しない。人数によらずアイコンだけの表示にする
                （名前は title で残す）。 */}
            {(() => {
              const currentMembers = data.members.filter((m) => m.in_group);
              return currentMembers.map((m) => (
                <span
                  key={m.character_id}
                  title={m.display_name}
                  // 右余白も左・上下と同じ1（4px）にする。
                  // 広いと名前があった場所のセル地がアイコン右に少し見える。
                  // 実効レベルバッジが出る時だけ、文字の右に余白を残す。
                  className={`flex items-center gap-1.5 rounded-full py-1 pl-1 text-xs font-bold ${
                    (m.friendliness_override !== null || m.tone_override !== null) &&
                    (m.effective_friendliness !== 3 || m.effective_tone !== 3)
                      ? "pr-2"
                      : "pr-1"
                  }`}
                  style={{ background: "var(--surface)", color: m.present ? "var(--text)" : "var(--dim)" }}
                >
                  <Avatar
                    imageUrl={m.image_url}
                    name={m.display_name}
                    themeColor={m.theme_color}
                    size={22}
                    onTapMenu={
                      m.present
                        ? toggleIconMenu(
                            { id: m.character_id, display_name: m.display_name, image_url: m.image_url },
                            `group-char-icon-chip-${m.character_id}`,
                          )
                        : undefined
                    }
                    menuAnchorId={`group-char-icon-chip-${m.character_id}`}
                    menuExpanded={iconMenu?.anchorId === `group-char-icon-chip-${m.character_id}`}
                  />
                  {/* メンバー別の上書きがあるキャラは、アイコンの横に実効レベルを
                      [友:3 ト:3] の簡潔表示で出す。
                      値 3 の項目はバッジ側で出さず、両方 3 ならバッジ自体が
                      出ない。 */}
                  {(m.friendliness_override !== null || m.tone_override !== null) && (
                    <MemberGaugeBadge name={m.display_name} friendliness={m.effective_friendliness} tone={m.effective_tone} />
                  )}
                </span>
              ));
            })()}
            {roleplayMember && (
              <span className="flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold text-white" style={{ background: "var(--accent-bg)" }}>
                {T.group.roleplayChip(roleplayMember.display_name, data.roleplay_continue ? T.roleplay.aiAlsoLabel : T.roleplay.selfOnlyLabel)}
              </span>
            )}
            {/* 自参加のタグ: 「自分も会話に入る」が有効な時は、
                他の参加者チップや「なりきり中」チップと同じ並びに、自分の
                参加名（未設定なら「あなた」）のタグを出す。なりきり中は
                なりきりが優先され自参加は効かないため、その間は出さない
                （吹き出し上の名前タグ selfNameTag と同じ優先関係）。 */}
            {data.self_join && data.roleplay_character_id == null && (
              <span className="flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold text-white" style={{ background: "var(--accent-bg)" }}>
                {data.self_name.trim() !== "" ? T.group.selfJoinChip(data.self_name) : T.group.selfJoinChipAnon}
              </span>
            )}
          </div>
        )}
        {data && (data.friendliness_level !== 3 || data.tone_level !== 3) && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {/* 友好度インジケーター: グループ全体の現在レベルを
                ラベルとメーターで常時表示する。変更は設定メニューから行う。
                値 3 は「未指定」として表示しない。
                両ゲージとも 3 の時はこの行自体を出さない。 */}
            {data.friendliness_level !== 3 && (
              <span
                className="flex items-center gap-2 rounded-full px-3 py-1.5"
                style={{ background: "var(--surface)" }}
                aria-label={T.friendliness.indicatorAria(data.friendliness_level, T.friendliness.labels[data.friendliness_level] ?? "")}
              >
                <span className="text-xs font-bold" style={{ color: "var(--text)" }}>
                  {T.friendliness.indicatorLabel(data.friendliness_level, T.friendliness.labels[data.friendliness_level] ?? "")}
                </span>
                <FriendlinessMeter level={data.friendliness_level} size="sm" />
              </span>
            )}
            {/* トーンインジケーター: 友好度と並べて、グループ
                全体のトーンレベルを常時表示する。友好度とは独立した別軸。
                友好度と同じく、値 3 の時は表示しない。 */}
            {data.tone_level !== 3 && (
              <span
                className="flex items-center gap-2 rounded-full px-3 py-1.5"
                style={{ background: "var(--surface)" }}
                aria-label={T.tone.indicatorAria(data.tone_level, T.tone.labels[data.tone_level] ?? "")}
              >
                <span className="text-xs font-bold" style={{ color: "var(--text)" }}>
                  {T.tone.indicatorLabel(data.tone_level, T.tone.labels[data.tone_level] ?? "")}
                </span>
                <ToneMeter level={data.tone_level} size="sm" />
              </span>
            )}
            {/* メンバー別の実効レベルは、上の参加者チップ内でアイコンの横に
                [友:3 ト:3] で出す（値 3 の項目は出さず、
                両方 3 ならバッジ自体を出さない）。ここには全体の
                インジケーターだけを置く。 */}
          </div>
        )}
        {dissolved && (
          <p className="mt-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--dim)" }}>
            {T.group.dissolvedNote}
          </p>
        )}
      </header>

      {reviewMode && data && (
        <div className="mx-3 mt-1 rounded-xl px-3 py-2" style={{ background: "var(--surface)" }} role="status">
          <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.review.groupBanner}
          </p>
        </div>
      )}

      {req && !(req.status === "failed" && req.request_id === dismissedFailureId) && <RequestBanner request={req} isGroup onDismissFailure={dismissCurrentFailure} />}

      {/* 音声生成待ちで掛け合いを保留している間は、返信待ち・生成中の
          バナーと同じ上部に音声生成中であることを出す。 */}
      {voiceGenerating && <VoiceGeneratingBanner onShow={reveal.showWithoutVoice} />}
      {reveal.autoplayConfirm && (
        <AutoplayConfirmDialog onAnswer={reveal.answerAutoplayConfirm} />
      )}

      {data?.topic_pending && (
        <div className="mx-3 mt-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
          {T.autoTopic.pendingBanner}
        </div>
      )}


      <div ref={scrollRef} onScroll={older.onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-none py-3" style={{ touchAction: "pan-y", overflowAnchor: "none" }}>
        {data?.has_older && (
          <button type="button" className="mx-auto block px-4 py-2 text-sm" disabled={state.isFetching} onClick={older.load}>
            以前のメッセージを読み込む
          </button>
        )}
        {state.isPending && <LoadingIndicator label={T.common.loadingChat} className="flex h-full flex-col items-center justify-center gap-3" />}
        {state.error && <p className="py-8 text-center text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>}
        {data && data.messages.length === 0 && (
          <p className="py-8 text-center text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.group.empty}
          </p>
        )}
        {/* 「最初から全て連続再生」はチャットの一番上（古い側）に置く。 */}
        {data && !data.has_older && (
          <VoiceAllPlayBar targetKind="group" targetId={groupId} state={voice.data} bodies={voiceBodies} chat={voiceChatInfo} skeleton={voiceLoading && voiceButtonIds.size > 0} />
        )}
        <div className="flex flex-col">
          {groupSegments.map((seg, segIndex) => (
            <Fragment key={seg.segmentNo}>
              {/* 日時の帯は、その区間の発言が1つでも出てから出す。
                  自動再生・文字送りで区間の発言が全て順番待ちの間は、
                  次の日付だけ先に見えないようにする。 */}
              {segIndex > 0 && seg.messages.some((m) => !hiddenIds.has(m.id)) && (
                <SegmentBand date={seg.date} />
              )}
              <div
                className={`relative z-10 flex flex-col gap-3 px-4 py-3 ${segIndex > 0 ? "rounded-t-3xl" : ""} ${segIndex < groupSegments.length - 1 ? "rounded-b-3xl" : ""}`}
                style={{ background: "var(--segment)" }}
              >
              {seg.messages.map((m, mi) => {
            const divider = unreadFromSeq != null && m.seq === unreadFromSeq ? (
              <div ref={(el) => { dividerRef.current = el; }}>
                <NewMessageDivider />
              </div>
            ) : null;
            // 自動再生・文字送りの順番が来るまでは吹き出しを出さない。
            if (hiddenIds.has(m.id)) return <Fragment key={m.id}>{divider}</Fragment>;
            // 自動レビューが走った回のバッチの最後の発言の後ろに置く結果ボタン。
            const autoReviewBtn = autoReviewBatchEndIds.has(m.id) ? (
              <AutoReviewResultButton onOpen={() => setAutoReviewRequestId(m.request_id)} />
            ) : null;
            // 音声の連続再生バーは生成分の最後の発言の後ろに置く。
            const voiceBatchBar =
              m.request_id != null && seg.messages[mi + 1]?.request_id !== m.request_id ? (
                <VoiceBatchBar
                  targetKind="group"
                  targetId={groupId}
                  state={voice.data}
                  requestId={m.request_id}
                  bodies={voiceBodies}
                  chat={voiceChatInfo}
                  skeleton={voiceLoading && voiceSkeletonBatches.has(m.request_id)}
                />
              ) : null;
            // 再生成ボタン: レビューモードの時だけ、バッチの
            // 先頭発言の上に置く。
            const regenBar = reviewMode && groupRegenBarByMsgId.get(m.id) ? (
              <RegenBatchBar
                batch={groupRegenBarByMsgId.get(m.id)!}
                onRegen={() => setRegenSheet({ mode: "create", requestId: groupRegenBarByMsgId.get(m.id)!.request_id })}
                onHistory={() => setRegenSheet({ mode: "history", requestId: groupRegenBarByMsgId.get(m.id)!.request_id })}
                onDelete={() => {
                  const b = groupRegenBarByMsgId.get(m.id)!;
                  // 削除範囲はサーバ側（deleteBatchAndFollowing）に合わせ、
                  // バッチのきっかけになった利用者発言も含める: バッチ先頭の
                  // 直前に連続する利用者由来の発言（話題・指示、または
                  // なりきり発言）まで遡ってから数える。AIが書いた利用者の
                  // 続き発言（ai_authored）は利用者の送信ではないため含めない。
                  const allMsgs = data?.messages ?? [];
                  const batchIdx = allMsgs.findIndex((x) => x.id === m.id);
                  let startSeq = m.seq;
                  if (batchIdx > 0) {
                    let i = batchIdx;
                    while (i > 0) {
                      const prev = allMsgs[i - 1]!;
                      const isUserOriginated =
                        (prev.kind === "user" && !prev.ai_authored) || (prev.kind === "character" && prev.user_authored);
                      if (isUserOriginated && prev.request_id == null) {
                        startSeq = prev.seq;
                        i--;
                      } else break;
                    }
                  }
                  const range = allMsgs.filter((x) => x.seq >= startSeq);
                  const batchIds = new Set(range.map((x) => x.request_id).filter((v): v is number => v != null));
                  setDeleteSheet({
                    requestId: b.request_id,
                    messageCount: range.length,
                    batchCount: batchIds.size,
                    hasActive: !!req && (req.status === "pending" || req.status === "processing") && req.request_id != null && req.request_id > b.request_id,
                  });
                }}
              />
            ) : null;
            if (m.kind === "user" && m.is_topic) {
              return (
                <Fragment key={m.id}>
                  {divider}
                  <div className={`flex flex-col items-center ${enteringIds.has(m.id) ? "bubble-enter" : ""}`}>
                    <TopicCard body={m.body} source={m.topic_source} />
                    <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{formatClock(m.created_at)}</span>
                    {m.id === cancelTargetId && (
                      <CancelSendButton onCancel={() => cancelSend.mutate()} pending={cancelSend.isPending} />
                    )}
                  </div>
                </Fragment>
              );
            }
            // 区間の区切りはフレームの途切れと帯で示す。
            if (m.kind === "user") {
              return (
                <Fragment key={m.id}>
                  {divider}
                  <div className={`flex flex-col items-end ${enteringIds.has(m.id) ? "bubble-enter-self" : ""}`}>
                    {/* 自参加時の名前タグ: 他の参加者の名前表示と同じ書式で、
                        吹き出しの上に小さく出す（AIの続き発言も同じ分岐を通る）。 */}
                    {selfNameTag && (
                      <span className="font-display mb-0.5 text-xs font-bold" style={{ color: "var(--dim)" }}>{selfNameTag}</span>
                    )}
                    {/* 自分のテキストの再生でも1文字ずつ表示するため、本文は
                        文字送り表示にする（なりきり発言と同じ漏れ）。 */}
                    <div className="max-w-[82%] rounded-3xl rounded-br-md px-4 py-2.5 text-base whitespace-pre-wrap text-white" style={{ background: "var(--accent-bg)" }}>
                      <RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} />
                    </div>
                    <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{T.group.topicTime(formatClock(m.created_at))}</span>
                    {/* 自分の声: 全体ONの時だけ item が付く。 */}
                    <VoiceBubbleButton targetKind="group" targetId={groupId} messageId={m.id} item={voice.byMessage.get(m.id)} body={m.body} align="right" voiceOff={voice.data?.resolved_mode === "off"} skeleton={voiceLoading && voiceButtonIds.has(m.id)} chat={voiceChatInfo} />
                    {m.id === cancelTargetId && (
                      <CancelSendButton onCancel={() => cancelSend.mutate()} pending={cancelSend.isPending} />
                    )}
                  </div>
                </Fragment>
              );
            }
            if (m.kind === "narration") {
              // ナレーション: 吹き出しにせず、アバター・名前なしで
              // 中央揃えのシステムメッセージ的に表示する。
              return (
                <Fragment key={m.id}>
                  {divider}
                  {regenBar}
                  <div className={`flex justify-center px-2 py-1 ${enteringIds.has(m.id) ? "bubble-enter" : ""}`}>
                    <p className="max-w-[88%] text-center text-sm leading-relaxed whitespace-pre-wrap" style={{ color: "var(--dim)" }}>
                      <RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} />
                    </p>
                  </div>
                  <VoiceBubbleButton targetKind="group" targetId={groupId} messageId={m.id} item={voice.byMessage.get(m.id)} body={m.body} align="center" voiceOff={voice.data?.resolved_mode === "off"} skeleton={voiceLoading && voiceButtonIds.has(m.id)} chat={voiceChatInfo} />
                  {autoReviewBtn}
                  {voiceBatchBar}
                </Fragment>
              );
            }
            if (m.kind === "raw") {
              return (
                <Fragment key={m.id}>
                  {divider}
                  {regenBar}
                  <div className={`rounded-2xl px-4 py-3 ${enteringIds.has(m.id) ? "bubble-enter" : ""}`} style={{ border: "1.5px dashed var(--danger)", background: "var(--surface)" }}>
                    <p className="text-xs font-bold" style={{ color: "var(--danger)" }}>{T.group.rawHeading}</p>
                    <p className="mt-1 text-sm whitespace-pre-wrap" style={{ color: "var(--text)" }}><RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} /></p>
                  </div>
                  {autoReviewBtn}
                </Fragment>
              );
            }
            const member = m.character_id != null ? memberById.get(m.character_id) : undefined;
            // 参加者・元参加者の発言は member 側の画像を使い、過去の
            // ゲスト発言は guest_image_url / guest_theme_color を使う
            // （ゲスト機能は削除済みで、新規発言では付かない）。どちらも無ければ
            // Avatar 側で頭文字アバターになる（画像が壊れている場合も
            // Avatar の onError で頭文字へ落ちる）。
            const avatarImageUrl = member?.image_url ?? m.guest_image_url;
            const avatarThemeColor = member?.theme_color ?? m.guest_theme_color;
            // なりきり発言は、キャラのアイコンと名前の吹き出しにしつつ、
            // 利用者本人が書いた物だと分かるよう通常の送信と同じ色にする。
            // 自分で書いた発言はレビュー対象にしない。
            const isRoleplayLine = m.user_authored;
            // アイコンタップで開く設定吹き出しの対象。参加者・元参加者は
            // キャラ本体が残っている時だけ、過去のゲスト発言は登録キャラと
            // 紐付いている時だけ開く（モブは開かない）。
            const settingsTarget: CharacterSettingsTarget | null =
              member && member.present
                ? { id: member.character_id, display_name: member.display_name }
                : !member && m.guest_character_id != null
                  ? { id: m.guest_character_id, display_name: m.speaker_name }
                  : null;
            return (
              <Fragment key={m.id}>
                {divider}
                {regenBar}
                <div className={`flex items-start gap-2 ${enteringIds.has(m.id) ? "bubble-enter" : ""}`}>
                <Avatar
                  imageUrl={avatarImageUrl}
                  name={m.speaker_name}
                  themeColor={avatarThemeColor}
                  size={32}
                  onTapMenu={
                    settingsTarget
                      ? toggleIconMenu({ ...settingsTarget, image_url: avatarImageUrl }, `group-char-icon-${m.id}`)
                      : undefined
                  }
                  menuAnchorId={`group-char-icon-${m.id}`}
                  menuExpanded={iconMenu?.anchorId === `group-char-icon-${m.id}`}
                />
                <div className="flex max-w-[82%] flex-col">
                  <span className="font-display mb-0.5 text-xs font-bold" style={{ color: "var(--dim)" }}>{m.speaker_name}</span>
                  {reviewMode && m.character_id != null && !isRoleplayLine ? (
                    <button
                      type="button"
                      onClick={() => { setSelectedReviewId(m.id); setReviewError(""); setReviewNotice(""); }}
                      aria-pressed={selectedReviewId === m.id}
                      aria-label={T.review.selectMessageAria(m.body.slice(0, 40))}
                      className={`rounded-3xl rounded-bl-md px-4 py-2.5 text-left whitespace-pre-wrap ${loudBubbleClass(m.is_loud, m.body)}`}
                      style={{
                        background: selectedReviewId === m.id ? "var(--accent-soft)" : "var(--surface)",
                        color: "var(--text)",
                        outline: selectedReviewId === m.id ? "2px solid var(--accent)" : "1.5px dashed var(--border)",
                        outlineOffset: 2,
                      }}
                    >
                      <RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} />
                    </button>
                  ) : isRoleplayLine ? (
                    // なりきり発言もキャラの発言として再生するため、本文は
                    // 他のキャラ吹き出しと同じ文字送り表示にする（SE再生の
                    // 1文字ずつの表示と、連続再生時のスクロール目印。素のテキストだと再生しても全文が出たままだった）。
                    <div className="rounded-3xl rounded-bl-md px-4 py-2.5 text-base whitespace-pre-wrap text-white" style={{ background: "var(--accent-bg)" }}>
                      <RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} />
                    </div>
                  ) : (
                    <div className={`rounded-3xl rounded-bl-md px-4 py-2.5 whitespace-pre-wrap ${loudBubbleClass(m.is_loud, m.body)}`} style={{ background: "var(--surface)", color: "var(--text)" }}>
                      <RevealBodyText playKey={`group:${groupId}:${m.id}`} body={m.body} />
                    </div>
                  )}
                  <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{formatClock(m.created_at)}</span>
                  {/* なりきり発言はキャラの発言として、なりきったキャラの
                      音声設定で生成・再生できる。自分の声の
                      ON/OFFにはよらない。 */}
                  <VoiceBubbleButton targetKind="group" targetId={groupId} messageId={m.id} item={voice.byMessage.get(m.id)} body={m.body} voiceOff={voice.data?.resolved_mode === "off"} skeleton={voiceLoading && voiceButtonIds.has(m.id)} chat={voiceChatInfo} />
                  {reviewedMessageIds.has(m.id) && (
                    <MessageReviewHistoryButton onOpen={() => setReviewMessageId(m.id)} />
                  )}
                  {m.id === cancelTargetId && (
                    <CancelSendButton onCancel={() => cancelSend.mutate()} pending={cancelSend.isPending} selfStart />
                  )}
                </div>
                </div>
                {autoReviewBtn}
                {voiceBatchBar}
              </Fragment>
            );
              })}
              </div>
            </Fragment>
          ))}
          {showTyping && <TypingIndicator voiceGenerating={voiceGenerating} />}
          {/* 返事の選択肢: 「自分も会話に入る」が有効なグループで、
              直近の生成が提示した候補を、発言一覧の末尾（最新の生成バッチの
              直後）に流れの一部として埋め込む。入力欄の上に常時固定表示すると
              画面を圧迫するため、この形にした。タップするとその文がそのまま
              返信として送信される。送信待ちの間は出さない（サーバ側でも送信時に
              消去される）。候補は「押せるボタン」と分かる見た目にする:
              塗りのある面・枠・下方向の影で立体感を出し、押した時は沈む。 */}
          {data && !dissolved && data.self_join && data.roleplay_character_id == null && data.pending_choices.length > 0 && !waiting && !voiceWithheld && hiddenIds.size === 0 && (
            <div className="px-4 pt-1 pb-2">
              <p className="mb-1.5 px-1 text-xs" style={{ color: "var(--dim)" }}>{T.group.choicesLabel}</p>
              <div className="flex flex-wrap gap-2">
                {data.pending_choices.map((choice, i) => (
                  <button
                    key={`${i}-${choice}`}
                    type="button"
                    disabled={post.isPending}
                    onClick={() => post.mutate(choice)}
                    className="rounded-2xl px-4 py-3 text-left text-base font-bold shadow-[0_3px_0_var(--accent)] transition active:translate-y-[3px] active:shadow-none disabled:opacity-50"
                    style={{ background: "var(--accent-soft)", color: "var(--accent)", border: "2px solid var(--accent)" }}
                  >
                    {choice}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {!dissolved && (
        <div className="shrink-0 px-3" style={{ background: "var(--bg)", paddingBottom: CHAT_BOTTOM_PADDING }}>
          {data && !data.use_history && (
            <p className="mb-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }} role="note">
              {T.group.historyOffNote}
            </p>
          )}
          <DismissibleNotice text={reviewNotice} onDismiss={() => setReviewNotice("")} />
          {reviewMode && selectedReviewMsg && selectedReviewMsg.character_id != null && (
            <ReviewPanel
              speakerName={selectedReviewMsg.speaker_name}
              messageBody={selectedReviewMsg.body}
              busy={submitReview.isPending}
              error={reviewError}
              onSubmit={(feedback, verdict) => submitReview.mutate({ message_id: selectedReviewMsg.id, feedback, verdict })}
              onCancel={() => { setSelectedReviewId(null); setReviewError(""); }}
              onOpenHistory={() => setHistoryChar({ id: selectedReviewMsg.character_id!, name: selectedReviewMsg.speaker_name })}
            />
          )}
          <DismissibleNotice text={cancelNotice} onDismiss={() => setCancelNotice("")} />
          <WebSearchInputNote enabled={data?.web_search_enabled ?? false} />
          <GroupComposer
            serverDraft={state.data?.draft}
            clearSignal={clearSignal}
            restoredDraft={restoredDraft}
            waiting={waiting}
            voiceWithheld={voiceWithheld}
            topicPending={!!data?.topic_pending}
            topicBusy={topic.isPending}
            postBusy={post.isPending}
            roleplayName={roleplayMember?.display_name ?? null}
            selfJoin={!!data?.self_join}
            onTopic={() => topic.mutate()}
            onSubmit={handleSubmitPrompt}
            onError={setSendError}
          />
          {sendError && <p className="pb-2 text-sm" style={{ color: "var(--danger)" }}>{sendError}</p>}
          {topicError && <p className="pb-2 text-sm" style={{ color: "var(--danger)" }}>{topicError}</p>}
        </div>
      )}

      {iconMenu && (
        <CharacterIconMenu
          character={iconMenu.character}
          anchor={iconMenu.anchor}
          anchorId={iconMenu.anchorId}
          groupMembers={(data?.members ?? [])
            .filter((m) => m.character_id != null && m.character_id !== iconMenu.character.id)
            .map((m) => ({ id: m.character_id!, display_name: m.display_name }))}
          onClose={() => setIconMenu(null)}
        />
      )}

      {historyChar && (
        <ReviewHistorySheet
          characterId={historyChar.id}
          characterName={historyChar.name}
          onClose={() => setHistoryChar(null)}
        />
      )}

      {reviewMessageId != null && data && (
        <ConversationReviewHistorySheet
          targetKind="group"
          targetId={groupId}
          messageId={reviewMessageId}
          onClose={() => setReviewMessageId(null)}
        />
      )}

      {autoReviewRequestId != null && autoReviewMap.get(autoReviewRequestId) && (
        <AutoReviewResultSheet
          reviews={autoReviewMap.get(autoReviewRequestId)!}
          onClose={() => setAutoReviewRequestId(null)}
        />
      )}

      {showRoleplay && data && (
        <RoleplaySheet
          groupId={groupId}
          members={data.members}
          currentCharacterId={data.roleplay_character_id}
          currentContinue={data.roleplay_continue}
          currentSelfJoin={data.self_join}
          currentSelfName={data.self_name}
          currentSelfProfile={data.self_profile}
          onClose={() => setShowRoleplay(false)}
        />
      )}

      {groupMenuAnchor && data && (
        <CellMenuPopover
          ariaLabel={T.groupMenu.menuAria}
          anchor={groupMenuAnchor}
          anchorId="group-settings"
          items={((): PopoverMenuItem[] => {
            const reviewItem: PopoverMenuItem = {
              label: T.review.mode,
              icon: popoverIcons.reviewMode,
              active: reviewMode,
              trailing: reviewMode ? T.common.on : T.common.off,
              onSelect: toggleReviewMode,
            };
            // 解散済みグループはログ閲覧のみのため、設定吹き出しには
            // レビューモードだけを出す（従来もレビューモードだけは
            // 解散済みでも切り替えられた）。
            if (data.group.status !== "active") return [reviewItem];
            return [
              {
                label: T.flavors.button,
                icon: popoverIcons.flavor,
                active: data.flavors.length > 0,
                trailing: data.flavors.length > 0 ? String(data.flavors.length) : T.common.off,
                onSelect: () => setShowFlavors(true),
              },
              {
                label: T.groupMenu.autoTopic,
                icon: popoverIcons.autoTopic,
                active: data.auto_topic_enabled,
                trailing: data.auto_topic_enabled ? T.common.on : T.common.off,
                onSelect: () => setShowGroupAutoTopic(true),
              },
              {
                // オプション設定から取り出した単体項目。個人チャットと
                // 同じく、押した瞬間に ON/OFF を切り替える。
                label: T.webSearch.button,
                icon: popoverIcons.webSearch,
                active: data.web_search_enabled,
                trailing: data.web_search_enabled ? T.common.on : T.common.off,
                disabled: webSearchToggle.isPending,
                onSelect: () => webSearchToggle.mutate(!data.web_search_enabled),
              },
              reviewItem,
              ...(voice.data?.enabled
                ? [{
                    label: T.voice.settingsButton,
                    icon: popoverIcons.voice,
                    active: voice.data.resolved_mode !== "off",
                    trailing: voice.data.resolved_mode === "auto" ? T.voice.modeAuto : voice.data.resolved_mode === "off" ? T.voice.modeOff : T.voice.modeManual,
                    onSelect: () => setShowVoiceSettings(true),
                  }]
                : []),
              {
                label: T.chat.history,
                icon: popoverIcons.history,
                active: data.use_history,
                trailing: data.use_history ? T.common.on : T.common.off,
                disabled: historyToggle.isPending,
                onSelect: () => historyToggle.mutate(!data.use_history),
              },
              {
                label: data.is_favorite ? T.favorite.remove : T.favorite.add,
                icon: data.is_favorite ? popoverIcons.favoriteRemove : popoverIcons.favoriteAdd,
                separatorBefore: true,
                disabled: favoriteToggle.isPending,
                onSelect: () => favoriteToggle.mutate(!data.is_favorite),
              },
              { label: T.groupMenu.rename, icon: popoverIcons.rename, onSelect: () => setShowRenameGroup(true) },
              { label: T.groupMenu.editMembers, icon: popoverIcons.members, onSelect: () => setShowEditMembers(true) },
              {
                label: T.groupMenu.friendliness,
                icon: popoverIcons.friendliness,
                active:
                  data.friendliness_level !== 3 ||
                  data.members.some((m) => m.friendliness_override !== null),
                onSelect: () => setShowFriendliness(true),
              },
              {
                label: T.groupMenu.tone,
                icon: popoverIcons.tone,
                active:
                  data.tone_level !== 3 || data.members.some((m) => m.tone_override !== null),
                onSelect: () => setShowTone(true),
              },
              {
                label: T.groupMenu.options,
                icon: popoverIcons.options,
                active: data.allow_mobs || data.allow_narration,
                onSelect: () => setShowOptions(true),
              },
              { label: T.group.export, icon: popoverIcons.exportText, onSelect: () => setShowExport(true) },
              {
                label: T.groupMenu.deleteGroup,
                icon: popoverIcons.delete,
                danger: true,
                onSelect: () => setConfirm("delete"),
              },
            ];
          })()}
          onClose={() => setGroupMenuAnchor(null)}
        />
      )}

      {showVoiceSettings && (
        <ChatVoiceSettingsSheet
          targetKind="group"
          targetId={groupId}
          state={voice.data}
          characters={(data?.members ?? [])
            .filter((m) => m.present && m.in_group)
            .map((m) => ({ id: m.character_id, name: m.display_name }))}
          onClose={() => setShowVoiceSettings(false)}
        />
      )}

      {showGroupAutoTopic && data && (
        <AutoTopicSheet
          targetKind="group"
          targetId={groupId}
          targetName={T.autoTopic.groupTargetName(data.group.name)}
          currentEnabled={data.auto_topic_enabled}
          currentUnrelated={data.auto_topic_unrelated}
          currentRequest={data.auto_topic_request}
          onClose={() => setShowGroupAutoTopic(false)}
        />
      )}

      {showFlavors && data && (
        <FlavorSheet
          targetKind="group"
          targetId={groupId}
          current={data.flavors}
          onClose={() => setShowFlavors(false)}
        />
      )}

      {showOptions && data && (
        <GroupOptionsSheet
          groupId={groupId}
          currentMobs={data.allow_mobs}
          currentNarration={data.allow_narration}
          onClose={() => setShowOptions(false)}
        />
      )}

      {showRenameGroup && data && (
        <RenameGroupSheet
          groupId={groupId}
          currentName={data.group.name}
          currentAutoTitle={data.auto_title}
          onClose={() => setShowRenameGroup(false)}
        />
      )}

      {showEditMembers && data && (
        <GroupMembersSheet
          groupId={groupId}
          currentMemberIds={data.members.filter((m) => m.in_group).map((m) => m.character_id)}
          roleplayMember={roleplayMember ? { character_id: roleplayMember.character_id, display_name: roleplayMember.display_name } : null}
          onClose={() => setShowEditMembers(false)}
        />
      )}

      {showFriendliness && data && (
        <GroupFriendlinessSheet
          groupId={groupId}
          currentFriendliness={data.friendliness_level}
          members={data.members.filter((m) => m.in_group)}
          onClose={() => setShowFriendliness(false)}
        />
      )}

      {showTone && data && (
        <GroupToneSheet
          groupId={groupId}
          currentTone={data.tone_level}
          members={data.members.filter((m) => m.in_group)}
          onClose={() => setShowTone(false)}
        />
      )}

      {showExport && data && (
        <ExportSheet
          title={T.exportSheet.groupTitle(data.group.name)}
          queryKey={["export-group", String(groupId)]}
          fetchText={(showNames) => api.exportGroupText({ group_id: groupId, show_names: showNames })}
          onClose={() => setShowExport(false)}
        />
      )}

      {confirm === "delete" && (
        <ConfirmSheet
          title={T.group.deleteConfirmTitle}
          body={T.group.deleteConfirmBody}
          confirmLabel={T.common.deleteConfirm}
          busy={del.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => del.mutate()}
        />
      )}

      {regenSheet?.mode === "create" && (
        <RegenSheet
          target={{ kind: "group", id: groupId, requestId: regenSheet.requestId }}
          onClose={() => setRegenSheet(null)}
        />
      )}
      {regenSheet?.mode === "history" && (
        <RegenHistorySheet
          target={{ kind: "group", id: groupId, requestId: regenSheet.requestId }}
          onClose={() => setRegenSheet(null)}
        />
      )}
      {deleteSheet && (
        <DeleteBatchSheet
          target={{ kind: "group", id: groupId, requestId: deleteSheet.requestId }}
          messageCount={deleteSheet.messageCount}
          batchCount={deleteSheet.batchCount}
          hasActive={deleteSheet.hasActive}
          onClose={() => setDeleteSheet(null)}
        />
      )}
    </div>
  );
}
