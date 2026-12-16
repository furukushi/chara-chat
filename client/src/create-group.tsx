import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { charMatchesFilter, CategoryFilterSelect } from "./categories";
import type { CategoryItem, CategoryFilter } from "./categories";
import { sortCharactersBy, errMsg, FIELDS } from "./shared";
import type { CharacterItem, View } from "./shared";
import { Avatar, CharacterCheckList, CollapsibleFrame, SelectedCharacterIcons } from "./widgets";
import { ConfirmSheet, TopActionBar } from "./sheets";
import { FriendlinessSlider, MemberGaugeBadge, ToneSlider } from "./group";


export function CreateGroupSheet({ characters, categories, onClose, go }: { characters: CharacterItem[]; categories: CategoryItem[]; onClose: () => void; go: (v: View) => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<number[]>([]);
  const [autoTitle, setAutoTitle] = useState(false);
  // 友好度（2026-12-07 追加要望）: 作成時点で全体レベルを指定できる。
  // 既定は 3（ふつう）・ランダム無効。ランダムボタンは「有効化」のトグル
  // （2026-12-07 変更）: 有効にした時点では値は決まらず、グループが作られる
  // 時点でサーバが 1〜5 を振って決め、グループには具体値が保存される。
  // スライダーを手で動かすか、ボタンをもう一度押すとランダムは解除される。
  const [friendliness, setFriendliness] = useState(3);
  const [friendlinessRandom, setFriendlinessRandom] = useState(false);
  // 友好度のメンバー別上書き（2026-12-07 追加要望）: 初期状態は全員未設定
  // （キー自体が無い＝全体に合わせる）。スライダーを動かしたメンバーだけ
  // ここに 1〜5 が入り、作成時に上書きとして送る。「未設定に戻す」でキーを消す。
  const [memberOverrides, setMemberOverrides] = useState<Record<number, number>>({});
  // トーン（2026-12-07）: 友好度とは独立した第2のゲージ。全体レベル（初期値3、
  // ランダムあり）とメンバー別上書き（初期は全員未設定）を友好度と対称に持つ。
  const [tone, setTone] = useState(3);
  // トーンのランダムも友好度と同じトグル方式（独立）。
  const [toneRandom, setToneRandom] = useState(false);
  const [memberToneOverrides, setMemberToneOverrides] = useState<Record<number, number>>({});
  const [error, setError] = useState("");
  const [step, setStep] = useState<1 | 2>(1);
  // ページ切り替え時はシート内のスクロールを一番上へ戻す（2026-12-08、
  // 利用者要望）。2ページ目へ進んだ時も、1ページ目へ戻った時も同じ。
  // このシートはページではなくシート内パネルがスクロールするため、
  // パネル要素の scrollTop を直接戻す。
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [step]);
  // シート内のカテゴリ絞り込み（v1.23、階層対応 v1.26）: "all" = 未指定（全員）/
  // "none" = 未分類のみ / 数値 = そのカテゴリ（子孫カテゴリを含む）。
  // 一覧側の絞り込み・並び替え設定とは独立に持ち、並びは設定に関わらず常に五十音順にする。
  const [catFilter, setCatFilter] = useState<CategoryFilter>("all");
  const visibleCharacters = sortCharactersBy(
    characters.filter((c) => charMatchesFilter(c, categories, catFilter)),
    "gojuon",
  );
  // 誰も選ばずに「次へ」を押した時のランダム選択の確認（2026-12-17、
  // 利用者要望）。表示中のキャラ（選択中のカテゴリ）から、最低〜最大の
  // 範囲で人数をランダムに決めて選ぶ。既定は従来のランダム作成と同じ
  // 3〜8人で、表示中が少ない時はその人数までに寄せる。
  const [showRandomConfirm, setShowRandomConfirm] = useState(false);
  const [randomMin, setRandomMin] = useState(3);
  const [randomMax, setRandomMax] = useState(8);
  const create = useMutation({
    // ゲスト・モブ・ナレーション・Web検索は作成時には指定しない（全て
    // オフで作成し、必要なら作成後にグループ設定から変える）。
    // メンバー別上書きは、スライダーを動かした（＝ memberOverrides にある）
    // メンバー分だけを送る。未設定のメンバーは送らない（サーバ側で null）。
    mutationFn: async () =>
      await api.createGroup({
        name: name.trim(),
        character_ids: selected,
        allow_guests: false,
        allow_mobs: false,
        allow_narration: false,
        web_search: false,
        auto_title: autoTitle,
        friendliness_level: friendliness,
        friendliness_random: friendlinessRandom,
        member_friendliness_overrides: selected
          .filter((id) => memberOverrides[id] !== undefined)
          .map((id) => ({ character_id: id, level: memberOverrides[id]! })),
        tone_level: tone,
        tone_random: toneRandom,
        member_tone_overrides: selected
          .filter((id) => memberToneOverrides[id] !== undefined)
          .map((id) => ({ character_id: id, level: memberToneOverrides[id]! })),
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      onClose();
      go({ kind: "group", groupId: r.id, unreadFromSeq: null });
    },
    onError: (e) => setError(errMsg(e, T.createGroup.createFailed)),
  });
  const toggle = (id: number) => {
    setSelected((prev) => {
      if (prev.includes(id)) {
        // 参加者から外れたメンバーの上書きは破棄する（再選択時は未設定から）。
        // トーンの上書きも同じ規則で破棄する。
        setMemberOverrides((ov) => {
          if (ov[id] === undefined) return ov;
          const next = { ...ov };
          delete next[id];
          return next;
        });
        setMemberToneOverrides((ov) => {
          if (ov[id] === undefined) return ov;
          const next = { ...ov };
          delete next[id];
          return next;
        });
        return prev.filter((x) => x !== id);
      }
      if (prev.length >= 8) { setError(T.createGroup.maxMembersError); return prev; }
      setError("");
      return [...prev, id];
    });
  };
  const goNext = () => {
    if (selected.length < 1) {
      // 誰も選んでいない時は、表示中のキャラでランダムに選ぶか確認する。
      if (visibleCharacters.length < 1) { setError(T.createGroup.randomNoVisible); return; }
      const cap = Math.min(8, visibleCharacters.length);
      setRandomMin(Math.min(3, cap));
      setRandomMax(cap);
      setError("");
      setShowRandomConfirm(true);
      return;
    }
    setError("");
    setStep(2);
  };
  const confirmRandomSelect = () => {
    const cap = Math.min(8, visibleCharacters.length);
    const min = Math.max(1, Math.min(randomMin, cap));
    const max = Math.max(min, Math.min(randomMax, cap));
    const count = min + Math.floor(Math.random() * (max - min + 1));
    const shuffled = [...visibleCharacters];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }
    setSelected(shuffled.slice(0, count).map((c) => c.id));
    setShowRandomConfirm(false);
    setError("");
    setStep(2);
  };
  const submit = () => {
    if (selected.length < 1) { setError(T.createGroup.selectRequired); setStep(1); return; }
    create.mutate();
  };
  const selectedCharacters = selected
    .map((id) => characters.find((c) => c.id === id))
    .filter((c): c is CharacterItem => c != null);
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.createGroup.title}>
      <div className="flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        {step === 1 ? (
          <TopActionBar
            title={T.createGroup.title}
            stepLabel={`${T.common.stepIndicator(1, 2)} ${T.common.stepCharacters}`}
            leftLabel={T.common.cancel}
            onLeft={onClose}
            rightLabel={T.common.next}
            onRight={goNext}
            onClose={onClose}
          />
        ) : (
          <TopActionBar
            title={T.createGroup.title}
            stepLabel={`${T.common.stepIndicator(2, 2)} ${T.common.stepSettings}`}
            leftLabel={T.common.back}
            onLeft={() => setStep(1)}
            rightLabel={T.createGroup.create}
            onRight={submit}
            rightDisabled={create.isPending}
            onClose={onClose}
          />
        )}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {step === 1 ? (
            <>
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.createGroup.membersHeading}</p>
              <SelectedCharacterIcons characters={selectedCharacters} />
              {categories.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <CategoryFilterSelect id="group-create-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
                  <span className="text-xs" style={{ color: "var(--dim)" }}>{T.common.selectedCount(selected.length)}</span>
                </div>
              )}
              {categories.length === 0 && (
                <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.common.selectedCount(selected.length)}</p>
              )}
              <CharacterCheckList
                characters={visibleCharacters}
                selected={selected}
                onToggle={toggle}
                ariaLabel={(c) => T.createGroup.joinAria(c.display_name)}
              />
            </>
          ) : (
            <>
              <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.common.stepCharacters}</p>
              <SelectedCharacterIcons characters={selectedCharacters} />
              <label className="mt-4 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="group-name">{T.createGroup.nameLabel}</label>
              <input
                id="group-name"
                {...FIELDS.createGroup.name}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={T.createGroup.namePlaceholder}
                disabled={autoTitle}
                className="mt-1 w-full rounded-2xl px-3 py-2 text-sm disabled:opacity-50"
                style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
              />
              <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
                <input
                  type="checkbox"
                  checked={autoTitle}
                  onChange={(e) => setAutoTitle(e.target.checked)}
                  aria-label={T.createGroup.autoTitleLabel}
                  className="mt-0.5 h-5 w-5 shrink-0"
                />
                <span>
                  <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.createGroup.autoTitleLabel}</span>
                </span>
              </label>

      {/* ゲージ設定は2つの開閉枠に分ける（2026-12-08、利用者要望）:
                  「グループ全体の設定」に全体の友好度・トーン、「メンバー別の
                  設定」にメンバー別の友好度・トーンを入れる。どちらも初期状態は
                  閉じている（CollapsibleFrame の既定）。 */}
              <CollapsibleFrame title={T.createGroup.overallSettingsHeading} className="mt-5">
      {/* 友好度（2026-12-07 追加要望）: スライダーで全体レベルを指定する。
                  ランダムボタンは有効化のトグル（2026-12-07 変更）: 有効中は値は
                  まだ決まらず、スライダー側のバッジが「ランダム」になる。作成の
                  時点で値が決まる。スライダーを手で動かすとランダムは解除され、
                  その値の固定になる。ボタンの再押下でも解除できる。 */}
              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.friendliness.createHeading}</p>
                  <button
                    type="button"
                    aria-label={T.friendliness.randomAria}
                    aria-pressed={friendlinessRandom}
                    onClick={() => setFriendlinessRandom((v) => !v)}
                    className="rounded-full px-3 py-1.5 text-xs font-bold"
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
                  {T.friendliness.createDesc}
                </p>
                <div className="mt-2">
                  <FriendlinessSlider
                    value={friendliness}
                    onChange={(lv) => { setFriendliness(lv); setFriendlinessRandom(false); }}
                    ariaLabel={T.friendliness.createAria}
                    isRandom={friendlinessRandom}
                  />
                </div>
              </div>
      {/* トーン（2026-12-07）: 友好度と対称に、全体レベルをスライダーで
                  指定する。友好度とは独立で、片方を動かしてももう片方は変わらない。
                  ランダムボタンも友好度と同じ有効化トグル。 */}
              <div className="mt-5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.tone.createHeading}</p>
                  <button
                    type="button"
                    aria-label={T.tone.randomAria}
                    aria-pressed={toneRandom}
                    onClick={() => setToneRandom((v) => !v)}
                    className="rounded-full px-3 py-1.5 text-xs font-bold"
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
                  {T.tone.createDesc}
                </p>
                <div className="mt-2">
                  <ToneSlider
                    value={tone}
                    onChange={(lv) => { setTone(lv); setToneRandom(false); }}
                    ariaLabel={T.tone.createAria}
                    isRandom={toneRandom}
                  />
                </div>
              </div>
              </CollapsibleFrame>
              <CollapsibleFrame title={T.createGroup.memberSettingsHeading} className="mt-4">
      {/* 友好度のメンバー別上書き（2026-12-07 追加要望）: 選んだ参加者ごとに
                  スライダーを出す。初期状態は全員「未設定（全体に合わせる）」で、
                  スライダーは実効レベル（上書き ?? 全体）の位置から始まる。
                  動かした時点でそのメンバーは上書き状態になり、「未設定に戻す」で
                  未設定へ戻せる。全体スライダーを変えると、未設定メンバーの実効
                  レベルだけが追随する。 */}
              {selectedCharacters.length > 0 && (
                <div>
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.friendliness.createMemberHeading}</p>
                  <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                    {T.friendliness.createMemberDesc}
                  </p>
                  <div className="mt-3 flex flex-col gap-4">
                    {selectedCharacters.map((c) => {
                      const ov = memberOverrides[c.id];
                      const isUnset = ov === undefined;
                      const effective = ov ?? friendliness;
                      // 全体がランダム有効で、このメンバーが未設定なら実効もまだ
                      // 決まっていないため、数字ではなく「ランダム」と出す。
                      const effectiveIsRandom = isUnset && friendlinessRandom;
                      // トーン側の実効も同じ規則で求め、バッジに一緒に並べる。
                      const toneOv = memberToneOverrides[c.id];
                      const toneEffective = toneOv ?? tone;
                      const toneEffectiveIsRandom = toneOv === undefined && toneRandom;
                      return (
                        <div key={c.id}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Avatar imageUrl={c.image_url} name={c.display_name} themeColor={c.theme_color} size={32} />
                            <span className="min-w-20 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{c.display_name}</span>
                            {/* 実効レベルはアイコン横の簡潔バッジ [友:3 ト:3] で出す（2026-12-07 変更要望）。 */}
                            <MemberGaugeBadge
                              name={c.display_name}
                              friendliness={effectiveIsRandom ? "random" : effective}
                              tone={toneEffectiveIsRandom ? "random" : toneEffective}
                            />
                          </div>
                          <div className="mt-1.5 flex items-center gap-2 pl-10">
                            <FriendlinessSlider
                              value={effective}
                              onChange={(lv) => setMemberOverrides((prev) => ({ ...prev, [c.id]: lv }))}
                              ariaLabel={T.friendliness.createMemberOverrideAria(c.display_name)}
                            />
                          </div>
                          <div className="mt-1 flex items-center gap-2 pl-10">
                            {isUnset ? (
                              <span className="text-xs" style={{ color: "var(--dim)" }}>{T.friendliness.createMemberUnset}</span>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setMemberOverrides((prev) => {
                                    const next = { ...prev };
                                    delete next[c.id];
                                    return next;
                                  })
                                }
                                aria-label={`${c.display_name}: ${T.friendliness.unsetButton}`}
                                className="rounded-full px-3 py-1 text-xs font-bold"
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
                </div>
              )}
      {/* トーンのメンバー別上書き（2026-12-07）: 友好度のメンバー別上書きと
                  対称。初期状態は全員「未設定（全体に合わせる）」で、スライダーを
                  動かしたメンバーだけが上書きとして作成に反映される。 */}
              {selectedCharacters.length > 0 && (
                <div className="mt-5">
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.tone.createMemberHeading}</p>
                  <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                    {T.tone.createMemberDesc}
                  </p>
                  <div className="mt-3 flex flex-col gap-4">
                    {selectedCharacters.map((c) => {
                      const ov = memberToneOverrides[c.id];
                      const isUnset = ov === undefined;
                      const effective = ov ?? tone;
                      // 友好度側と同じ: 全体ランダム＋未設定なら実効は「ランダム」。
                      const effectiveIsRandom = isUnset && toneRandom;
                      // 友好度側の実効も同じ規則で求め、バッジに一緒に並べる。
                      const friendlinessOv = memberOverrides[c.id];
                      const friendlinessEffective = friendlinessOv ?? friendliness;
                      const friendlinessEffectiveIsRandom = friendlinessOv === undefined && friendlinessRandom;
                      return (
                        <div key={c.id}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Avatar imageUrl={c.image_url} name={c.display_name} themeColor={c.theme_color} size={32} />
                            <span className="min-w-20 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>{c.display_name}</span>
                            {/* 実効レベルはアイコン横の簡潔バッジ [友:3 ト:3] で出す（2026-12-07 変更要望）。 */}
                            <MemberGaugeBadge
                              name={c.display_name}
                              friendliness={friendlinessEffectiveIsRandom ? "random" : friendlinessEffective}
                              tone={effectiveIsRandom ? "random" : effective}
                            />
                          </div>
                          <div className="mt-1.5 flex items-center gap-2 pl-10">
                            <ToneSlider
                              value={effective}
                              onChange={(lv) => setMemberToneOverrides((prev) => ({ ...prev, [c.id]: lv }))}
                              ariaLabel={T.tone.createMemberOverrideAria(c.display_name)}
                            />
                          </div>
                          <div className="mt-1 flex items-center gap-2 pl-10">
                            {isUnset ? (
                              <span className="text-xs" style={{ color: "var(--dim)" }}>{T.tone.createMemberUnset}</span>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setMemberToneOverrides((prev) => {
                                    const next = { ...prev };
                                    delete next[c.id];
                                    return next;
                                  })
                                }
                                aria-label={`${c.display_name}: ${T.tone.unsetButton}`}
                                className="rounded-full px-3 py-1 text-xs font-bold"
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
                </div>
              )}
              </CollapsibleFrame>
            </>
          )}
          {error && <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
      {showRandomConfirm && (
        <ConfirmSheet
          title={T.createGroup.randomConfirmTitle}
          body={T.createGroup.randomConfirmBody(visibleCharacters.length)}
          confirmLabel={T.createGroup.randomYes}
          confirmTone="accent"
          onCancel={() => setShowRandomConfirm(false)}
          onConfirm={confirmRandomSelect}
        >
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <label className="text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="group-random-min">
              {T.createGroup.randomMinLabel}
            </label>
            <select
              id="group-random-min"
              value={randomMin}
              onChange={(e) => {
                const v = Number(e.target.value);
                setRandomMin(v);
                if (v > randomMax) setRandomMax(v);
              }}
              className="rounded-full px-3 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {Array.from({ length: Math.min(8, visibleCharacters.length) }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>{T.createGroup.randomMemberCount(n)}</option>
              ))}
            </select>
            <span aria-hidden="true" style={{ color: "var(--dim)" }}>〜</span>
            <label className="text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="group-random-max">
              {T.createGroup.randomMaxLabel}
            </label>
            <select
              id="group-random-max"
              value={randomMax}
              onChange={(e) => {
                const v = Number(e.target.value);
                setRandomMax(v);
                if (v < randomMin) setRandomMin(v);
              }}
              className="rounded-full px-3 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {Array.from({ length: Math.min(8, visibleCharacters.length) }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>{T.createGroup.randomMemberCount(n)}</option>
              ))}
            </select>
          </div>
        </ConfirmSheet>
      )}
    </div>
  );
}
