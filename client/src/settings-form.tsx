import { useState } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { CharacterAdvancedSettingsSheet } from "./character-menu";
import { FIELDS, errMsg } from "./shared";
import type { CharacterItem } from "./shared";
import { SheetHeader } from "./sheets";


type SettingsFormData = ApiResponse<typeof api, "getCharacterSettingsForm">;

/** 新規作成フォームの初期値（全項目空）。名前だけ入力すれば作成できる。 */
const EMPTY_SETTINGS_FORM: SettingsFormData = {
  id: 0,
  display_name: "",
  editable: true,
  name: "",
  summary: "",
  greeting: "",
  background_text: "",
  background_links: [],
  link_summary: "",
  portrayal_focus: "",
  video_urls: [],
  video_notes: "",
  user_relationship: "",
  call_user_as: "",
  speech_style: "",
  speech_first_person: "",
  speech_second_person: "",
  speech_catchphrase: "",
  speech_memo: "",
  avatar_memory: "",
  elements: [],
  traits: [],
};

export const editInputStyle = {
  background: "var(--surface-alt)",
  color: "var(--text)",
  border: "1px solid var(--border)",
} as const;

function EditTextField({
  label,
  fieldProps,
  value,
  onChange,
}: {
  label: string;
  fieldProps?: Record<string, unknown>;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div>
      <label className="block text-sm font-bold" style={{ color: "var(--text)" }}>
        {label}
        <input
          {...fieldProps}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="mt-1 w-full rounded-2xl px-3 py-2.5 font-normal"
          style={editInputStyle}
        />
      </label>
    </div>
  );
}

function EditAreaField({
  label,
  fieldProps,
  value,
  onChange,
  rows = 4,
  hint,
}: {
  label: string;
  fieldProps?: Record<string, unknown>;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  hint?: string;
}) {
  return (
    <div>
      <label className="block text-sm font-bold" style={{ color: "var(--text)" }}>
        {label}
        <textarea
          {...fieldProps}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={rows}
          className="mt-1 w-full rounded-2xl px-3 py-2.5 font-normal"
          style={editInputStyle}
        />
      </label>
      {hint && (
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{hint}</p>
      )}
    </div>
  );
}

function EditSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="font-display text-base font-bold" style={{ color: "var(--text)" }}>{title}</h3>
      <div className="mt-2 flex flex-col gap-3">{children}</div>
    </section>
  );
}

type TraitDraft = { id: string; label: string; examplesText: string; enabled: boolean };
type ElementDraft = { key: string; value: string };

/** 設定の編集フォーム本体。初期値は取得済みのフォームデータから作る。
 * character が null の場合は新規作成モードで、同じ項目フォーマットのまま
 * createCharacter へ送る（詳細設定ボタンは出さない）。 */
function CharacterSettingsEditForm({
  character,
  initial,
  onClose,
  onOpenAdvanced,
}: {
  character: CharacterItem | null;
  initial: SettingsFormData;
  onClose: () => void;
  onOpenAdvanced?: () => void;
}) {
  const queryClient = useQueryClient();
  const isCreate = character === null;
  const F = isCreate ? FIELDS.createCharacter : FIELDS.updateCharacterSettings;
  const [name, setName] = useState(initial.name);
  const [summary, setSummary] = useState(initial.summary);
  const [greeting, setGreeting] = useState(initial.greeting);
  const [backgroundText, setBackgroundText] = useState(initial.background_text);
  const [linksText, setLinksText] = useState(initial.background_links.join("\n"));
  const [linkSummary, setLinkSummary] = useState(initial.link_summary);
  const [portrayalFocus, setPortrayalFocus] = useState(initial.portrayal_focus);
  const [videoUrlsText, setVideoUrlsText] = useState(initial.video_urls.join("\n"));
  const [videoNotes, setVideoNotes] = useState(initial.video_notes);
  const [userRelationship, setUserRelationship] = useState(initial.user_relationship);
  const [callUserAs, setCallUserAs] = useState(initial.call_user_as);
  const [speechStyle, setSpeechStyle] = useState(initial.speech_style);
  const [firstPerson, setFirstPerson] = useState(initial.speech_first_person);
  const [secondPerson, setSecondPerson] = useState(initial.speech_second_person);
  const [catchphrase, setCatchphrase] = useState(initial.speech_catchphrase);
  const [speechMemo, setSpeechMemo] = useState(initial.speech_memo);
  const [avatarMemory, setAvatarMemory] = useState(initial.avatar_memory);
  const [elements, setElements] = useState<ElementDraft[]>(initial.elements);
  const [traits, setTraits] = useState<TraitDraft[]>(
    initial.traits.map((t) => ({ id: t.id, label: t.label, examplesText: t.examples.join("\n"), enabled: t.enabled })),
  );
  const [error, setError] = useState("");

  const save = useMutation({
    mutationFn: async () => {
      const fields = {
        name: name.trim(),
        summary,
        greeting,
        background_text: backgroundText,
        background_links: linksText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
        link_summary: linkSummary,
        portrayal_focus: portrayalFocus,
        video_urls: videoUrlsText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
        video_notes: videoNotes,
        user_relationship: userRelationship,
        call_user_as: callUserAs,
        speech_style: speechStyle,
        speech_first_person: firstPerson,
        speech_second_person: secondPerson,
        speech_catchphrase: catchphrase,
        speech_memo: speechMemo,
        avatar_memory: avatarMemory,
        elements,
        traits: traits.map((t) => ({
          id: t.id,
          label: t.label,
          examples: t.examplesText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
          enabled: t.enabled,
        })),
      };
      return character === null
        ? await api.createCharacter(fields)
        : await api.updateCharacterSettings({ character_id: character.id, ...fields });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      if (character !== null) {
        queryClient.invalidateQueries({ queryKey: ["chat", character.id] });
        queryClient.invalidateQueries({ queryKey: ["group"] });
        queryClient.invalidateQueries({ queryKey: ["character-settings", character.id] });
        queryClient.invalidateQueries({ queryKey: ["character-settings-form", character.id] });
      }
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });

  const submit = () => {
    if (!name.trim()) {
      setError(T.settingsEdit.nameRequired);
      return;
    }
    setError("");
    save.mutate();
  };

  const updateTrait = (idx: number, patch: Partial<TraitDraft>) =>
    setTraits((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  const updateElement = (idx: number, patch: Partial<ElementDraft>) =>
    setElements((prev) => prev.map((e, i) => (i === idx ? { ...e, ...patch } : e)));

  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
        {isCreate ? T.createCharacter.intro : T.settingsEdit.intro}
      </p>

      <EditSection title={T.settingsEdit.sectionBasic}>
        <EditTextField label={T.settingsEdit.labelName} fieldProps={F.name} value={name} onChange={setName} />
        <EditAreaField label={T.settingsEdit.labelSummary} fieldProps={F.summary} value={summary} onChange={setSummary} rows={3} />
        <EditAreaField label={T.settingsEdit.labelGreeting} fieldProps={F.greeting} value={greeting} onChange={setGreeting} rows={3} />
        <EditAreaField label={T.settingsEdit.labelAvatarMemory} fieldProps={F.avatar_memory} value={avatarMemory} onChange={setAvatarMemory} rows={3} />
      </EditSection>

      <EditSection title={T.settingsEdit.sectionBackground}>
        <EditAreaField label={T.settingsEdit.labelBackgroundText} fieldProps={F.background_text} value={backgroundText} onChange={setBackgroundText} rows={8} />
        <EditAreaField label={T.settingsEdit.labelLinks} value={linksText} onChange={setLinksText} rows={3} hint={T.settingsEdit.hintOnePerLine} />
        <EditAreaField label={T.settingsEdit.labelLinkSummary} fieldProps={F.link_summary} value={linkSummary} onChange={setLinkSummary} rows={4} />
        <EditAreaField label={T.settingsEdit.labelPortrayalFocus} fieldProps={F.portrayal_focus} value={portrayalFocus} onChange={setPortrayalFocus} rows={3} hint={T.settingsEdit.hintPortrayalFocus} />
        <EditAreaField label={T.settingsEdit.labelVideoUrls} value={videoUrlsText} onChange={setVideoUrlsText} rows={3} hint={T.settingsEdit.hintOnePerLine} />
      </EditSection>

      <EditSection title={T.settingsEdit.sectionSpeech}>
        <EditAreaField label={T.settingsEdit.labelSpeechStyle} fieldProps={F.speech_style} value={speechStyle} onChange={setSpeechStyle} rows={4} />
        <EditTextField label={T.settingsEdit.labelFirstPerson} fieldProps={F.speech_first_person} value={firstPerson} onChange={setFirstPerson} />
        <EditTextField label={T.settingsEdit.labelSecondPerson} fieldProps={F.speech_second_person} value={secondPerson} onChange={setSecondPerson} />
        <EditAreaField label={T.settingsEdit.labelCatchphrase} fieldProps={F.speech_catchphrase} value={catchphrase} onChange={setCatchphrase} rows={2} />
        <EditAreaField label={T.settingsEdit.labelSpeechMemo} fieldProps={F.speech_memo} value={speechMemo} onChange={setSpeechMemo} rows={3} />
        <EditAreaField label={T.settingsEdit.labelVideoNotes} fieldProps={F.video_notes} value={videoNotes} onChange={setVideoNotes} rows={4} hint={T.settingsEdit.hintVideoNotes} />
      </EditSection>

      <EditSection title={T.settingsEdit.sectionRelation}>
        <EditAreaField label={T.settingsEdit.labelUserRelationship} fieldProps={F.user_relationship} value={userRelationship} onChange={setUserRelationship} rows={3} />
        <EditTextField label={T.settingsEdit.labelCallUserAs} fieldProps={F.call_user_as} value={callUserAs} onChange={setCallUserAs} />
      </EditSection>

      <EditSection title={T.settingsEdit.sectionAppearance}>
        <div className="flex flex-col gap-2">
          {elements.map((el, i) => (
            <div key={i} className="flex items-start gap-2">
              <input
                aria-label={T.settingsEdit.elementKeyAria(i)}
                value={el.key}
                onChange={(e) => updateElement(i, { key: e.target.value })}
                placeholder={T.settingsEdit.elementKeyPlaceholder}
                className="w-28 shrink-0 rounded-2xl px-3 py-2.5 text-sm"
                style={editInputStyle}
              />
              <input
                aria-label={T.settingsEdit.elementValueAria(i)}
                value={el.value}
                onChange={(e) => updateElement(i, { value: e.target.value })}
                placeholder={T.settingsEdit.elementValuePlaceholder}
                className="min-w-0 flex-1 rounded-2xl px-3 py-2.5 text-sm"
                style={editInputStyle}
              />
              <button
                type="button"
                aria-label={T.settingsEdit.elementDeleteAria(i)}
                onClick={() => setElements((prev) => prev.filter((_, j) => j !== i))}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-base"
                style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setElements((prev) => [...prev, { key: "", value: "" }])}
            className="self-start rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.settingsEdit.addElement}
          </button>
        </div>
      </EditSection>

      <EditSection title={T.settingsEdit.sectionTraits}>
        <div className="flex flex-col gap-3">
          {traits.map((t, i) => (
            <div key={i} className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
              <div className="flex items-center gap-2">
                <input
                  aria-label={T.settingsEdit.traitNameAria(i)}
                  value={t.label}
                  onChange={(e) => updateTrait(i, { label: e.target.value })}
                  placeholder={T.settingsEdit.traitNamePlaceholder}
                  className="min-w-0 flex-1 rounded-xl px-3 py-2 text-sm font-bold"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
                <button
                  type="button"
                  aria-label={T.settingsEdit.traitDeleteAria(i)}
                  onClick={() => setTraits((prev) => prev.filter((_, j) => j !== i))}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base"
                  style={{ background: "var(--surface)", color: "var(--danger)" }}
                >
                  ×
                </button>
              </div>
              <label className="mt-2 block text-xs font-bold" style={{ color: "var(--dim)" }}>
                {T.settingsEdit.traitExamplesLabel}
                <textarea
                  value={t.examplesText}
                  onChange={(e) => updateTrait(i, { examplesText: e.target.value })}
                  rows={2}
                  className="mt-1 w-full rounded-xl px-3 py-2 text-sm font-normal"
                  style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </label>
              <label className="mt-2 flex items-center gap-2 text-sm" style={{ color: "var(--text)" }}>
                <input
                  type="checkbox"
                  checked={t.enabled}
                  onChange={(e) => updateTrait(i, { enabled: e.target.checked })}
                  className="h-5 w-5"
                />
                {T.settingsEdit.traitEnabled}
              </label>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setTraits((prev) => [...prev, { id: "", label: "", examplesText: "", enabled: true }])}
            className="self-start rounded-full px-4 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.settingsEdit.addTrait}
          </button>
        </div>
      </EditSection>

      {error && <p className="text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      {onOpenAdvanced && (
        <button
          type="button"
          onClick={onOpenAdvanced}
          className="w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.settingsEdit.advancedButton}
        </button>
      )}
      <div className="flex gap-3">
        <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
          {T.common.cancel}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={save.isPending}
          className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent)" }}
        >
          {isCreate
            ? save.isPending
              ? T.createCharacter.submitting
              : T.createCharacter.submit
            : save.isPending
              ? T.common.saving
              : T.common.save}
        </button>
      </div>
    </div>
  );
}

/** 設定を編集するシート（設定メニューから開く）。旧「概要を確認する」画面は
 * この画面へ統合した: 概要（表示名・元の名前・取り込み元ID・登録日時）を
 * 上部に表示し、その下に編集フォームを置く。生成に使われる設定本文・関係と
 * 呼び方（出力）は場所を取るため常時表示せず、「出力を確認する」ボタンを
 * 押した時だけ広げる。レビュー関連の項目（設定全体へのレビュー）は本体
 * フォームには置かず、保存ボタンの上の「詳細設定」ボタンから詳細設定の
 * 画面（CharacterAdvancedSettingsSheet）へ移動して扱う。 */
export function CharacterSettingsEditSheet({ character, onClose }: { character: CharacterItem; onClose: () => void }) {
  const [showOutput, setShowOutput] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const q = useQuery({
    queryKey: ["character-settings-form", character.id],
    queryFn: () => api.getCharacterSettingsForm({ character_id: character.id }),
  });
  const overview = useQuery({
    queryKey: ["character-settings", character.id],
    queryFn: () => api.getCharacterSettings({ character_id: character.id }),
  });
  const o = overview.data;
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.settingsEdit.sheetAria(character.display_name)}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.settingsEdit.title} closeAria={T.common.close} onClose={onClose} />
        {o && (
          <div className="mt-3 flex flex-col gap-4">
            <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.settingsEdit.sectionOverview}</h3>
            <dl className="flex flex-col gap-1.5 text-sm">
              <div className="flex gap-2">
                <dt className="w-24 shrink-0 font-bold" style={{ color: "var(--dim)" }}>{T.characterSettings.displayName}</dt>
                <dd style={{ color: "var(--text)" }}>{o.display_name}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="w-24 shrink-0 font-bold" style={{ color: "var(--dim)" }}>{T.characterSettings.originalName}</dt>
                <dd style={{ color: "var(--text)" }}>{o.name}</dd>
              </div>
              {o.source_profile_id && (
                <div className="flex gap-2">
                  <dt className="w-24 shrink-0 font-bold" style={{ color: "var(--dim)" }}>{T.characterSettings.sourceProfileId}</dt>
                  <dd className="break-all" style={{ color: "var(--text)" }}>{o.source_profile_id}</dd>
                </div>
              )}
              <div className="flex gap-2">
                <dt className="w-24 shrink-0 font-bold" style={{ color: "var(--dim)" }}>{T.characterSettings.createdAt}</dt>
                <dd style={{ color: "var(--text)" }}>{new Date(o.created_at).toLocaleString("ja-JP")}</dd>
              </div>
            </dl>
            <div>
              <button
                type="button"
                onClick={() => setShowOutput((v) => !v)}
                aria-expanded={showOutput}
                className="rounded-full px-4 py-2 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {showOutput ? T.settingsEdit.hideOutput : T.settingsEdit.showOutput}
              </button>
              {showOutput && (
                <div className="mt-3 flex flex-col gap-4">
                  <div>
                    <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.characterSettings.settingsTextHeading}</h3>
                    <p className="mt-1.5 rounded-2xl p-3 text-sm leading-relaxed whitespace-pre-wrap" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                      {o.settings_text}
                    </p>
                  </div>
                  {o.relation_text && (
                    <div>
                      <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.characterSettings.relationTextHeading}</h3>
                      <p className="mt-1.5 rounded-2xl p-3 text-sm leading-relaxed whitespace-pre-wrap" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
                        {o.relation_text}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>
            <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.settingsEdit.overviewNote} {T.characterSettings.footerNote}
            </p>
          </div>
        )}
        {q.isPending && <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>}
        {q.error && (
          <div className="mt-3">
            <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
            <button type="button" onClick={() => q.refetch()} className="mt-2 rounded-full px-4 py-2 text-sm font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
              {T.common.reload}
            </button>
          </div>
        )}
        {q.data && !q.data.editable && (
          <>
            <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.settingsEdit.notEditable}
            </p>
            <button
              type="button"
              onClick={() => setShowAdvanced(true)}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.settingsEdit.advancedButton}
            </button>
          </>
        )}
        {q.data && q.data.editable && (
          <div className="mt-3">
            <CharacterSettingsEditForm character={character} initial={q.data} onClose={onClose} onOpenAdvanced={() => setShowAdvanced(true)} />
          </div>
        )}
      </div>
      {showAdvanced && (
        <CharacterAdvancedSettingsSheet
          character={character}
          onBack={() => setShowAdvanced(false)}
          onClose={onClose}
        />
      )}
    </div>
  );
}

/** キャラクターを一から作成するシート（キャラ追加の導線から開く）。
 * 「設定を編集する」と同じ項目フォーマットのフォームを使い、名前だけ
 * 必須で作成できる。作成したキャラは取り込みで追加したキャラと同じ扱い。 */
export function CharacterCreateSheet({ onClose }: { onClose: () => void }) {
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.createCharacter.sheetAria}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.createCharacter.title} closeAria={T.common.close} onClose={onClose} />
        <div className="mt-3">
          <CharacterSettingsEditForm character={null} initial={EMPTY_SETTINGS_FORM} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}

/** 表示名の変更シート。設定本文・会話履歴には影響しない。 */
/** 名前変更シートの共通形（キャラの表示名／グループ名で共用）。
 * 文言・入力欄の属性・保存処理・保存後に無効化するクエリは呼び出し側から渡す。 */
export function RenameSheet({
  texts,
  inputId,
  fieldProps,
  currentName,
  onSave,
  invalidateKeys,
  onClose,
  extra,
  extraChanged,
  inputDisabled,
}: {
  texts: { title: string; description: string; label: string; nameRequired: string };
  inputId: string;
  fieldProps: Record<string, unknown>;
  currentName: string;
  onSave: (name: string) => Promise<unknown>;
  invalidateKeys: unknown[][];
  onClose: () => void;
  /** 名前入力欄を入力不可にするか（グループ名の「おまかせ」ON時）。 */
  inputDisabled?: boolean;
  /** 名前入力欄の下へ差し込む追加の設定UI（グループ名の「おまかせ」等）。 */
  extra?: ReactNode;
  /** extra 側の値が初期値から変わっているか。名前が同じでも保存が必要になる。 */
  extraChanged?: boolean;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(currentName);
  const [error, setError] = useState("");
  const rename = useMutation({
    mutationFn: async (v: string) => await onSave(v),
    onSuccess: () => {
      for (const key of invalidateKeys) queryClient.invalidateQueries({ queryKey: key });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.changeFailed)),
  });
  const submit = () => {
    const v = name.trim();
    if (!v) {
      setError(texts.nameRequired);
      return;
    }
    if (v === currentName && !extraChanged) {
      onClose();
      return;
    }
    setError("");
    rename.mutate(v);
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={texts.title}>
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <h2 className="font-display text-lg font-bold" style={{ color: "var(--text)" }}>{texts.title}</h2>
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {texts.description}
        </p>
        <label className="mt-4 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor={inputId}>
          {texts.label}
        </label>
        <input
          id={inputId}
          {...(fieldProps as InputHTMLAttributes<HTMLInputElement>)}
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={inputDisabled}
          className="mt-1 w-full rounded-2xl px-3 py-2.5 disabled:opacity-50"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        />
        {extra}
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.cancel}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={rename.isPending}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent)" }}
          >
            {rename.isPending ? T.common.saving : T.common.change}
          </button>
        </div>
      </div>
    </div>
  );
}

export function RenameCharacterSheet({ character, onClose }: { character: CharacterItem; onClose: () => void }) {
  return (
    <RenameSheet
      texts={T.renameCharacter}
      inputId="rename-display-name"
      fieldProps={FIELDS.renameCharacter.display_name}
      currentName={character.display_name}
      onSave={async (v) => await api.renameCharacter({ character_id: character.id, display_name: v })}
      invalidateKeys={[["home"], ["chat", character.id], ["group"]]}
      onClose={onClose}
    />
  );
}
