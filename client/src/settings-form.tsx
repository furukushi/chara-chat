import { useEffect, useRef, useState } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { CharacterReviewSheet } from "./character-menu";
import { CollapsibleFrame } from "./widgets";
import { FIELDS, deviceKey, errMsg } from "./shared";
import type { CharacterSettingsTarget } from "./shared";
import { ConfirmSheet, SheetHeader, useBackdropClose } from "./sheets";
import { categoryOptionLabel, categoryTreeEntries } from "./categories";
import { ImageSelectField } from "./image-edit";
import type { SelectedImage } from "./image-edit";


type SettingsFormData = ApiResponse<typeof api, "getCharacterSettingsForm">;
/** フォーム初期値（id・表示名・編集可否はフォーム本体では使わない）。 */
export type SettingsFormInitial = Omit<SettingsFormData, "id" | "display_name" | "editable">;
/** 他キャラとの関係の入力1件分（2欄: 相手名＋接し方、および不在時常時含有フラグ）。 */
export type RelationDraft = {
  target_name: string;
  target_character_id: number | null;
  attitude: string;
  always_include: boolean;
};
/** 保存で送る値（設定フォームの項目一式）。 */
export type SettingsFormFields = {
  name: string;
  summary: string;
  greeting: string;
  background_text: string;
  background_links: string[];
  link_summary: string;
  portrayal_focus: string;
  video_urls: string[];
  video_notes: string;
  speech_style: string;
  speech_first_person: string;
  speech_second_person: string;
  speech_memo: string;
  theme_color: string;
  avatar_memory: string;
  elements: { key: string; value: string }[];
  flavor_level: number;
  traits: {
    id: string;
    label: string;
    examples: string[];
    enabled: boolean;
    frequency: number | null;
    scenes: string[];
  }[];
  character_relations: RelationDraft[];
};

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
  speech_style: "",
  speech_first_person: "",
  speech_second_person: "",
  speech_memo: "",
  theme_color: "",
  avatar_memory: "",
  elements: [],
  flavor_level: 3,
  traits: [],
  character_relations: [],
};

/** 特性の「出る場面」のプリセット（アバター管理と共通の値）。プリセット外の
 * 値（自由入力・取り込み済みのカスタム場面）は、チップとして表示し続ける
 * （外してもチップは残るため、押し直せば戻せる）。 */
const FLAVOR_SCENE_PRESETS = ["挨拶時", "完了時", "成功時", "失敗時", "ふだん"] as const;

/** 特性1件の「出る場面」の上限（サーバ側スキーマの scenes.max と同じ）。 */
const TRAIT_SCENES_MAX = 10;

const THEME_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export const editInputStyle = {
  background: "var(--surface-alt)",
  color: "var(--text)",
  border: "1px solid var(--border)",
} as const;

/** 節の脇に付ける小さなタグ。付けるのは表示・参考資料の
 * 「会話・小説生成対象外」だけ（必須判定には影響しない）。 */
function FieldTag({ text }: { text: string }) {
  return (
    <span
      className="ml-2 inline-block rounded-full px-2 py-0.5 align-middle text-[11px] font-bold"
      style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
    >
      {text}
    </span>
  );
}

function EditTextField({
  label,
  fieldProps,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  fieldProps?: Record<string, unknown>;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="block text-sm font-bold" style={{ color: "var(--text)" }}>
      {label}
      <input
        {...fieldProps}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="mt-1 w-full rounded-2xl px-3 py-2.5 font-normal"
        style={editInputStyle}
      />
    </label>
  );
}

function EditAreaField({
  label,
  fieldProps,
  value,
  onChange,
  rows = 4,
  placeholder,
}: {
  label: string;
  fieldProps?: Record<string, unknown>;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
}) {
  return (
    <label className="block text-sm font-bold" style={{ color: "var(--text)" }}>
      {label}
      <textarea
        {...fieldProps}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={rows}
        placeholder={placeholder}
        className="mt-1 w-full rounded-2xl px-3 py-2.5 font-normal"
        style={editInputStyle}
      />
    </label>
  );
}

function EditSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section>
      <h3 className="font-display text-base font-bold" style={{ color: "var(--text)" }}>
        {title}
      </h3>
      <div className="mt-2 flex flex-col gap-3">{children}</div>
    </section>
  );
}

/** 段階スライダー（特徴の出やすさ0〜5）。
 * min・max・step はサーバのスキーマ由来（fieldProps）をそのまま使う。 */
function EditSliderField({
  label,
  fieldProps,
  value,
  onChange,
  lowLabel,
  highLabel,
  valueLabel,
  note,
}: {
  label: string;
  fieldProps?: Record<string, unknown>;
  value: number;
  onChange: (v: number) => void;
  lowLabel?: string;
  highLabel?: string;
  valueLabel: string;
  note?: string;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{label}</span>
        <span className="text-sm font-bold" style={{ color: "var(--accent)" }}>{valueLabel}</span>
      </div>
      <input
        {...fieldProps}
        type="range"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full"
        style={{ accentColor: "var(--accent)" }}
      />
      {(lowLabel || highLabel) && (
        <div className="flex justify-between text-xs" style={{ color: "var(--dim)" }}>
          <span>{lowLabel}</span>
          <span>{highLabel}</span>
        </div>
      )}
      {note && (
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{note}</p>
      )}
    </div>
  );
}

/** テーマカラー欄。色見本（アバター枠の見え方）＋カラーピッカー＋
 * 16進数入力＋未設定に戻す。未設定時は通常の色（--accent）で見せる。 */
function ThemeColorField({
  fieldProps,
  value,
  onChange,
}: {
  fieldProps?: Record<string, unknown>;
  value: string;
  onChange: (v: string) => void;
}) {
  const valid = THEME_COLOR_RE.test(value.trim());
  const shown = valid ? value.trim() : "var(--accent)";
  return (
    <div>
      <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>
        {T.settingsEdit.labelThemeColor}
      </span>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <span
          aria-hidden="true"
          className="h-10 w-10 shrink-0 rounded-full"
          style={{
            background: shown,
            boxShadow: `0 0 0 2px var(--surface), 0 0 0 4px ${shown}`,
          }}
        />
        <input
          type="color"
          aria-label={T.settingsEdit.themeColorPickAria}
          value={valid ? value.trim().toLowerCase() : "#2a6baa"}
          onChange={(e) => onChange(e.target.value)}
          className="h-10 w-14 shrink-0 cursor-pointer rounded-2xl"
          style={editInputStyle}
        />
        <input
          {...fieldProps}
          aria-label={T.settingsEdit.themeColorHexAria}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={T.settingsEdit.themeColorUnset}
          className="w-28 shrink-0 rounded-2xl px-3 py-2.5 text-sm"
          style={editInputStyle}
        />
        <button
          type="button"
          onClick={() => onChange("")}
          disabled={!value}
          className="shrink-0 rounded-full px-3 py-2 text-sm font-bold disabled:opacity-40"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.settingsEdit.themeColorClear}
        </button>
      </div>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        {T.settingsEdit.themeColorNote}
      </p>
    </div>
  );
}

export type TraitDraft = {
  id: string;
  label: string;
  examplesText: string;
  enabled: boolean;
  /** 個別頻度。null＝全体の量に従う。 */
  frequency: number | null;
  /** 「全体に従わない」側の数値の控え。全体に従うへ切り替えても保持し、
   * 戻した時にスライダーが直前の値から始まるようにする（保存はしない）。 */
  customFrequency: number;
  /** 選択中の場面（保存対象）。 */
  scenes: string[];
  /** プリセット外の場面名の一覧（取り込み済み＋自由入力で足したもの）。
   * 選択を外してもここに残るため、チップを押し直せば戻せる。未選択の
   * ものは保存されず、次に開いた時は表示されない。 */
  customScenes: string[];
  /** 場面の自由入力欄の入力中テキスト。 */
  sceneInput: string;
};
type ElementDraft = { key: string; value: string };

/** 手動作成フォームの入力途中の内容そのもの（送信形ではなく画面の
 * 状態のまま。1行1件の欄は打った通りのテキスト、特性は場面チップの
 * 控えや自由入力中の文字まで含む）。入力中にアプリを離れても
 * 復帰できるよう、追加ページが控えとして保存・復元する。 */
export type ManualCreateInput = {
  image: SelectedImage | null;
  imageUrl: string;
  name: string;
  summary: string;
  greeting: string;
  backgroundText: string;
  linksText: string;
  linkSummary: string;
  portrayalFocus: string;
  videoUrlsText: string;
  videoNotes: string;
  speechStyle: string;
  firstPerson: string;
  secondPerson: string;
  speechMemo: string;
  themeColor: string;
  avatarMemory: string;
  elements: ElementDraft[];
  flavorLevel: number;
  traits: TraitDraft[];
  relations: RelationDraft[];
};

/** 設定の編集フォーム本体。初期値は取得済みのフォームデータから作る。
 * character が null の場合は新規作成モードで、同じ項目フォーマットのまま
 * createCharacter へ送る（レビューボタンは出さない）。
 * 項目の並びは目的別: 基本情報（名前・人物概要）／人物設定
 * （演じる時期・状況・人物設定・過去の出来事・思い出・外見の特徴の
 * 折りたたみ）／話し方（一人称・一般的な二人称・話し方・
 * 話し方の補足規則・挨拶の例）／他キャラとの関係（折りたたみ。
 * グループチャットから開いた時は自動展開し、同席相手を即追加できる）／
 * 反応・振る舞い（折りたたみ。特徴の出やすさ・反応・振る舞いの特徴・
 * 行動・態度の補足）／表示・参考資料（折りたたみ。テーマカラー・
 * 参考リンク・参考リンクのまとめ・参考動画URL）。
 * 段階統合中の「話し方の補足規則」「行動・態度の補足」は、
 * 既存データ（初期値・復帰した入力途中）がある場合のみ表示する
 * （新規作成・新規生成では原則空で、欄自体を出さない。表示判定は
 * 初期値で固定し、編集中に空にしても欄は消えない）。
 * background.link_summary は参考リンクのまとめ（生成対象外のメモ）
 * として表示・参考資料に置く。各項目のヒントは入力欄の中のプレースホルダー
 * （未入力時のみ表示）で示し、タグは表示・参考資料の
 * 「会話・小説生成対象外」だけを付ける。 */
function CharacterSettingsEditForm({
  character,
  initial,
  onClose,
  onSaved,
  onOpenReview,
  onSaveFields,
  submitLabel,
  initialInput,
  onInputChange,
  onDirtyChange,
  groupMembers,
}: {
  character: CharacterSettingsTarget | null;
  initial: SettingsFormInitial;
  /** キャンセル時の戻り先。 */
  onClose: () => void;
  /** 保存成功時の遷移先（保存した名前を渡す）。省略時は onClose と
   * 同じ（シートを閉じる）。 */
  onSaved?: (name: string) => void;
  onOpenReview?: () => void;
  /** 自動作成の下書き手編集用: 保存先を呼び出し側へ委ねる。 */
  onSaveFields?: (fields: SettingsFormFields) => Promise<void>;
  submitLabel?: string;
  /** 手動作成用: 復帰した入力途中の内容（あれば初期値より優先する）。 */
  initialInput?: ManualCreateInput | null;
  /** 手動作成用: 入力が変わるたび現在の内容を渡す（控えの保存用）。
   * 既存キャラの編集・下書き手編集では渡さない。 */
  onInputChange?: (input: ManualCreateInput) => void;
  /** 未保存の変更があるかどうかを親シートへ伝える。 */
  onDirtyChange?: (dirty: boolean) => void;
  /** グループチャットから開いた時の同席メンバー一覧（関係性のすぐ追加用）。 */
  groupMembers?: { id: number; display_name: string }[];
}) {
  const queryClient = useQueryClient();
  const isDraftEdit = !!onSaveFields;
  const isCreate = character === null && !isDraftEdit;
  const F = character === null ? FIELDS.createCharacter : FIELDS.updateCharacterSettings;
  const [image, setImage] = useState<SelectedImage | null>(initialInput?.image ?? null);
  const [imageUrl, setImageUrl] = useState(initialInput?.imageUrl ?? "");
  const [name, setName] = useState(initialInput?.name ?? initial.name);
  const [summary, setSummary] = useState(initialInput?.summary ?? initial.summary);
  const [greeting, setGreeting] = useState(initialInput?.greeting ?? initial.greeting);
  const [backgroundText, setBackgroundText] = useState(initialInput?.backgroundText ?? initial.background_text);
  const [linksText, setLinksText] = useState(initialInput?.linksText ?? initial.background_links.join("\n"));
  const [linkSummary, setLinkSummary] = useState(initialInput?.linkSummary ?? initial.link_summary);
  const [portrayalFocus, setPortrayalFocus] = useState(initialInput?.portrayalFocus ?? initial.portrayal_focus);
  const [videoUrlsText, setVideoUrlsText] = useState(initialInput?.videoUrlsText ?? initial.video_urls.join("\n"));
  const [videoNotes, setVideoNotes] = useState(initialInput?.videoNotes ?? initial.video_notes);
  const [speechStyle, setSpeechStyle] = useState(initialInput?.speechStyle ?? initial.speech_style);
  const [firstPerson, setFirstPerson] = useState(initialInput?.firstPerson ?? initial.speech_first_person);
  const [secondPerson, setSecondPerson] = useState(initialInput?.secondPerson ?? initial.speech_second_person);
  const [speechMemo, setSpeechMemo] = useState(initialInput?.speechMemo ?? initial.speech_memo);
  const [themeColor, setThemeColor] = useState(initialInput?.themeColor ?? initial.theme_color);
  const [avatarMemory, setAvatarMemory] = useState(initialInput?.avatarMemory ?? initial.avatar_memory);
  const [elements, setElements] = useState<ElementDraft[]>(initialInput?.elements ?? initial.elements);
  const [flavorLevel, setFlavorLevel] = useState(initialInput?.flavorLevel ?? initial.flavor_level);
  const [traits, setTraits] = useState<TraitDraft[]>(
    initialInput?.traits ??
    initial.traits.map((t) => {
      const scenes = [...new Set(t.scenes.map((s) => s.trim()).filter(Boolean))];
      return {
        id: t.id,
        label: t.label,
        examplesText: t.examples.join("\n"),
        enabled: t.enabled,
        frequency: t.frequency,
        customFrequency: t.frequency ?? initial.flavor_level,
        scenes,
        // 保持JSONにあるプリセット外の場面は、選択中としてチップに戻す。
        customScenes: scenes.filter(
          (s) => !(FLAVOR_SCENE_PRESETS as readonly string[]).includes(s),
        ),
        sceneInput: "",
      };
    }),
  );
  const [relations, setRelations] = useState<RelationDraft[]>(() =>
    initialInput
      ? initialInput.relations.map((r) => ({ ...r }))
      : (initial.character_relations ?? []).map((r) => ({ ...r })),
  );
  // 並べ替え・削除でフォーカスやDOM状態がずれないよう、行ごとに安定したキーを持つ。
  const nextRelKeyRef = useRef(0);
  const [relationKeys, setRelationKeys] = useState<number[]>(() =>
    (initialInput ? initialInput.relations : (initial.character_relations ?? [])).map(
      () => nextRelKeyRef.current++,
    ),
  );
  // グループチャットから開いた時は同席相手をすぐ追加できるよう、最初から展開する。
  const [openRelations, setOpenRelations] = useState(() => Boolean(groupMembers?.length));
  // 登録キャラ一覧（他キャラとの関係の選択肢用。キャッシュ済みなら即時利用）。
  const homeCharsQuery = useQuery({
    queryKey: ["home"],
    queryFn: () => api.listHome({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const allRegisteredChars = (homeCharsQuery.data?.characters ?? [])
    .filter((c) => character == null || c.id !== character.id)
    .map((c) => ({ id: c.id, display_name: c.display_name, category_ids: c.category_ids }));
  // 相手キャラの選択肢はカテゴリ名を見出し（optgroup）にして並べる。
  // 並びは常に五十音順で、編集中キャラと同じカテゴリの区画を優先して
  // 上に出す（区画同士の並びは一覧のカテゴリ順と同じ木順）。
  // 複数カテゴリのキャラは一覧のカテゴリ順と同じく各カテゴリの区画に
  // 現れ、カテゴリが無いキャラは「未分類」区画へ入る（未分類は最後。
  // ただし編集中キャラ自身が未分類の時は、同じカテゴリとして先頭）。
  // グループ参加者もカテゴリ区画の中に含める（クイック追加のチップは
  // 別に残る）。一覧に居ない参加者は未分類として残す。
  const relationCharGroups = (() => {
    const categories = homeCharsQuery.data?.categories ?? [];
    const categoryIds = new Set(categories.map((c) => c.id));
    const candidates = [
      ...allRegisteredChars,
      ...(groupMembers ?? [])
        .filter((m) => !allRegisteredChars.some((c) => c.id === m.id))
        .map((m) => ({ id: m.id, display_name: m.display_name, category_ids: [] as number[] })),
    ];
    const byCategory = new Map<number, typeof candidates>();
    const unclassified: typeof candidates = [];
    for (const c of candidates) {
      const assigned = [...new Set(c.category_ids)].filter((id) => categoryIds.has(id));
      if (assigned.length === 0) {
        unclassified.push(c);
      } else {
        for (const id of assigned) {
          const arr = byCategory.get(id) ?? [];
          arr.push(c);
          byCategory.set(id, arr);
        }
      }
    }
    const byGojuon = (a: (typeof candidates)[number], b: (typeof candidates)[number]) => {
      const byName = a.display_name.localeCompare(b.display_name, "ja");
      return byName !== 0 ? byName : a.id - b.id;
    };
    const editingChar = character
      ? (homeCharsQuery.data?.characters ?? []).find((c) => c.id === character.id)
      : undefined;
    const editingCategoryIds = new Set(editingChar?.category_ids ?? []);
    const sections = categoryTreeEntries(categories)
      .filter(({ cat }) => (byCategory.get(cat.id)?.length ?? 0) > 0)
      .map(({ cat, depth }) => ({
        key: `cat-${cat.id}`,
        label: categoryOptionLabel(cat, depth),
        sameCategory: editingCategoryIds.has(cat.id),
        chars: [...(byCategory.get(cat.id) ?? [])].sort(byGojuon),
      }));
    const ordered = [
      ...sections.filter((sec) => sec.sameCategory),
      ...sections.filter((sec) => !sec.sameCategory),
    ];
    if (unclassified.length > 0) {
      const section = {
        key: "cat-none",
        label: T.common.uncategorized,
        sameCategory: !!editingChar && editingChar.category_ids.length === 0,
        chars: [...unclassified].sort(byGojuon),
      };
      if (section.sameCategory) ordered.unshift(section);
      else ordered.push(section);
    }
    return ordered;
  })();
  const registeredCharById = new Map<number, { id: number; display_name: string }>([
    ...allRegisteredChars.map((c) => [c.id, c] as const),
    ...(groupMembers ?? []).map((m) => [m.id, m] as const),
  ]);
  const updateRelation = (idx: number, patch: Partial<RelationDraft>) =>
    setRelations((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  // 関係欄の並び替え（↑↓）。配列の順序がそのまま保存・生成への
  // 反映順になるため、隣と入れ替えるだけでよい。
  const moveRelation = (idx: number, direction: -1 | 1) => {
    const target = idx + direction;
    if (target < 0 || target >= relations.length) return;
    setRelations((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      if (!moved) return prev;
      next.splice(target, 0, moved);
      return next;
    });
    setRelationKeys((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      if (moved === undefined) return prev;
      next.splice(target, 0, moved);
      return next;
    });
  };
  const addGroupMemberRelation = (member: { id: number; display_name: string }) => {
    setRelations((prev) => [
      ...prev,
      {
        target_name: member.display_name,
        target_character_id: member.id,
        attitude: "",
        always_include: false,
      },
    ]);
    setRelationKeys((prev) => [...prev, nextRelKeyRef.current++]);
  };
  const [error, setError] = useState("");
  // 「表示・参考資料」の折りたたみだけ開閉をここで持つ。テーマカラーの形式
  // エラー時に、閉じたままだと直す欄が見えないため自動で開く。
  const [openDetail, setOpenDetail] = useState(false);

  // 手動作成の入力途中の控え用に、現在の内容を呼び出し側へ渡す。
  // 開いた直後にも一度渡す（復帰した内容をそのまま控え直すだけで、
  // 呼び出し側が前回保存分と同じなら保存は走らない）。
  useEffect(() => {
    onInputChange?.({
      image,
      imageUrl,
      name,
      summary,
      greeting,
      backgroundText,
      linksText,
      linkSummary,
      portrayalFocus,
      videoUrlsText,
      videoNotes,
      speechStyle,
      firstPerson,
      secondPerson,
      speechMemo,
      themeColor,
      avatarMemory,
      elements,
      flavorLevel,
      traits,
      relations,
    });
  }, [
    onInputChange,
    image,
    imageUrl,
    name,
    summary,
    greeting,
    backgroundText,
    linksText,
    linkSummary,
    portrayalFocus,
    videoUrlsText,
    videoNotes,
    speechStyle,
    firstPerson,
    secondPerson,
    speechMemo,
    themeColor,
    avatarMemory,
    elements,
    flavorLevel,
    traits,
    relations,
  ]);

  const normalizeRelations = (list: RelationDraft[]) =>
    list
      .map((r) => ({
        target_name: r.target_name.trim(),
        target_character_id: r.target_character_id ?? null,
        attitude: r.attitude.trim(),
        always_include: r.always_include === true,
      }))
      .filter((r) => r.target_name !== "" && r.attitude !== "");

  // 保存で送る値そのもの。変更検知（保存ボタンの下の注記を出すかどうか）
  // にも使うため、送信時ではなくここで組み立てる。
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
    speech_style: speechStyle,
    speech_first_person: firstPerson,
    speech_second_person: secondPerson,
    speech_memo: speechMemo,
    theme_color: themeColor.trim().toLowerCase(),
    avatar_memory: avatarMemory,
    elements,
    flavor_level: flavorLevel,
    traits: traits.map((t) => ({
      id: t.id,
      label: t.label,
      examples: t.examplesText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
      enabled: t.enabled,
      frequency: t.frequency,
      scenes: t.scenes,
    })),
    character_relations: normalizeRelations(relations),
  };
  // 開いた時点の値を、保存で送る形にそろえて控える（名前・テーマカラーの
  // 正規化、1行1件の欄の分割、特性の場面の重複除去は送信側と同じ規則）。
  // 控えは開いた時のものに固定し、後から initial が差し替わっても
  // 変更検知の基準は動かさない。
  const [initialFieldsJson] = useState(() =>
    JSON.stringify({
      name: initial.name.trim(),
      summary: initial.summary,
      greeting: initial.greeting,
      background_text: initial.background_text,
      background_links: initial.background_links.map((l) => l.trim()).filter(Boolean),
      link_summary: initial.link_summary,
      portrayal_focus: initial.portrayal_focus,
      video_urls: initial.video_urls.map((l) => l.trim()).filter(Boolean),
      video_notes: initial.video_notes,
      speech_style: initial.speech_style,
      speech_first_person: initial.speech_first_person,
      speech_second_person: initial.speech_second_person,
      speech_memo: initial.speech_memo,
      theme_color: initial.theme_color.trim().toLowerCase(),
      avatar_memory: initial.avatar_memory,
      elements: initial.elements,
      flavor_level: initial.flavor_level,
      traits: initial.traits.map((t) => ({
        id: t.id,
        label: t.label,
        examples: t.examples.map((l) => l.trim()).filter(Boolean),
        enabled: t.enabled,
        frequency: t.frequency,
        scenes: [...new Set(t.scenes.map((s) => s.trim()).filter(Boolean))],
      })),
      character_relations: normalizeRelations(initial.character_relations ?? []),
    }),
  );
  const hasIncompleteRelation = relations.some((r) => {
    const hasName = r.target_name.trim() !== "";
    const hasAttitude = r.attitude.trim() !== "";
    return (hasName && !hasAttitude) || (!hasName && hasAttitude);
  });
  const isDirty = JSON.stringify(fields) !== initialFieldsJson || hasIncompleteRelation;
  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  const save = useMutation({
    mutationFn: async () => {
      if (onSaveFields) {
        await onSaveFields(fields);
        return;
      }
      if (character === null) {
        const created = await api.createCharacter({
          ...fields,
          ...(image ? { image_base64: image.image_base64, image_mime: image.image_mime } : {}),
        });
        return created.display_name;
      }
      await api.updateCharacterSettings({ character_id: character.id, ...fields });
    },
    onSuccess: (savedName) => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      if (character !== null) {
        queryClient.invalidateQueries({ queryKey: ["chat", character.id] });
        queryClient.invalidateQueries({ queryKey: ["group"] });
        queryClient.invalidateQueries({ queryKey: ["character-settings", character.id] });
        queryClient.invalidateQueries({ queryKey: ["character-settings-form", character.id] });
      }
      if (onSaved) onSaved(savedName ?? name.trim());
      else onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });

  const submit = () => {
    if (!name.trim()) {
      setError(T.settingsEdit.nameRequired);
      return;
    }
    if (hasIncompleteRelation) {
      setOpenRelations(true);
      setError("他キャラとの関係は、相手の名前と接し方の両方を入力してください。不要な行は削除してください。");
      return;
    }
    if (themeColor.trim() && !THEME_COLOR_RE.test(themeColor.trim())) {
      setOpenDetail(true);
      setError(T.settingsEdit.themeColorInvalid);
      return;
    }
    setError("");
    save.mutate();
  };

  const updateTrait = (idx: number, patch: Partial<TraitDraft>) =>
    setTraits((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));
  // 場面の自由入力を追加する。プリセットや既にあるカスタム場面と同じ名前
  // なら、そのチップを選択するだけにする（重複させない）。
  const addTraitScene = (idx: number) =>
    setTraits((prev) =>
      prev.map((t, i) => {
        if (i !== idx) return t;
        const scene = t.sceneInput.trim();
        if (!scene || t.scenes.includes(scene) || t.scenes.length >= TRAIT_SCENES_MAX) {
          return { ...t, sceneInput: "" };
        }
        const isPreset = (FLAVOR_SCENE_PRESETS as readonly string[]).includes(scene);
        return {
          ...t,
          scenes: [...t.scenes, scene],
          customScenes:
            isPreset || t.customScenes.includes(scene)
              ? t.customScenes
              : [...t.customScenes, scene],
          sceneInput: "",
        };
      }),
    );
  const updateElement = (idx: number, patch: Partial<ElementDraft>) =>
    setElements((prev) => prev.map((e, i) => (i === idx ? { ...e, ...patch } : e)));
  // 段階統合中の補足欄の表示判定。初期値（既存データ）か復帰した
  // 入力途中に中身がある場合のみ表示する。現在の値も条件に含めるため、
  // 後から非空の値が入った場合も表示され、編集中に空にしても
  // 初期値側の条件で表示が残る（欄が消えて戻せなくならない）。
  // 非表示の間も値は state に保持され、保存でそのまま送られる。
  const showSpeechMemo =
    initial.speech_memo.trim() !== "" ||
    (initialInput?.speechMemo.trim() ?? "") !== "" ||
    speechMemo.trim() !== "";
  const showVideoNotes =
    initial.video_notes.trim() !== "" ||
    (initialInput?.videoNotes.trim() ?? "") !== "" ||
    videoNotes.trim() !== "";
  // 「外見の特徴」「表示・参考資料」見出しの件数（中身がある事を閉じたまま
  // 分かるようにする）。
  const appearanceCount = elements.filter((e) => e.key.trim()).length;
  const memoCount =
    linksText.split(/\r?\n/).filter((l) => l.trim()).length +
    (linkSummary.trim() !== "" ? 1 : 0) +
    videoUrlsText.split(/\r?\n/).filter((l) => l.trim()).length;

  return (
    <div className="flex flex-col gap-5">
      {isCreate && (
        <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.createCharacter.intro}
        </p>
      )}

      {isCreate && (
        <EditSection title={T.createCharacter.imageHeading}>
          <p className="text-xs" style={{ color: "var(--dim)" }}>{T.createCharacter.imageNote}</p>
          <ImageSelectField value={image} onChange={setImage} urlInput={imageUrl} onUrlInputChange={setImageUrl} />
        </EditSection>
      )}

      <EditSection title={T.settingsEdit.sectionBasic}>
        <EditTextField label={T.settingsEdit.labelName} fieldProps={F.name} value={name} onChange={setName} placeholder={T.settingsEdit.placeholderName} />
        <EditAreaField label={T.settingsEdit.labelSummary} fieldProps={F.summary} value={summary} onChange={setSummary} rows={3} placeholder={T.settingsEdit.placeholderSummary} />
      </EditSection>

      <EditSection title={T.settingsEdit.sectionBackground}>
        <EditAreaField label={T.settingsEdit.labelPortrayalFocus} fieldProps={F.portrayal_focus} value={portrayalFocus} onChange={setPortrayalFocus} rows={3} placeholder={T.settingsEdit.placeholderPortrayalFocus} />
        <EditAreaField label={T.settingsEdit.labelBackgroundText} fieldProps={F.background_text} value={backgroundText} onChange={setBackgroundText} rows={8} placeholder={T.settingsEdit.placeholderBackgroundText} />
        <EditAreaField label={T.settingsEdit.labelAvatarMemory} fieldProps={F.avatar_memory} value={avatarMemory} onChange={setAvatarMemory} rows={3} placeholder={T.settingsEdit.placeholderAvatarMemory} />
        <CollapsibleFrame
          title={T.settingsEdit.sectionAppearance}
          summary={
            appearanceCount > 0 ? (
              <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                {T.settingsEdit.foldCount(appearanceCount)}
              </span>
            ) : undefined
          }
        >
        <div className="flex flex-col gap-3">
          <p className="text-xs" style={{ color: "var(--dim)" }}>{T.settingsEdit.appearanceNote}</p>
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
        </div>
        </CollapsibleFrame>
      </EditSection>

      <EditSection title={T.settingsEdit.sectionSpeech}>
        <EditTextField label={T.settingsEdit.labelFirstPerson} fieldProps={F.speech_first_person} value={firstPerson} onChange={setFirstPerson} placeholder={T.settingsEdit.placeholderFirstPerson} />
        <EditTextField label={T.settingsEdit.labelSecondPerson} fieldProps={F.speech_second_person} value={secondPerson} onChange={setSecondPerson} placeholder={T.settingsEdit.placeholderSecondPerson} />
        <EditAreaField label={T.settingsEdit.labelSpeechStyle} fieldProps={F.speech_style} value={speechStyle} onChange={setSpeechStyle} rows={4} placeholder={T.settingsEdit.placeholderSpeechStyle} />
        {showSpeechMemo && (
          <EditAreaField label={T.settingsEdit.labelSpeechMemo} fieldProps={F.speech_memo} value={speechMemo} onChange={setSpeechMemo} rows={3} placeholder={T.settingsEdit.placeholderSpeechMemo} />
        )}
        <EditAreaField label={T.settingsEdit.labelGreeting} fieldProps={F.greeting} value={greeting} onChange={setGreeting} rows={3} placeholder={T.settingsEdit.placeholderGreeting} />
      </EditSection>

      <CollapsibleFrame
        title={T.settingsEdit.sectionRelations}
        open={openRelations}
        onOpenChange={setOpenRelations}
        summary={
          relations.length > 0 ? (
            <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
              {T.settingsEdit.foldCount(relations.length)}
            </span>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.settingsEdit.relationsNote}
          </p>
          {groupMembers && groupMembers.length > 0 && (
            <div className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
              <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                {T.settingsEdit.relationsGroupQuickLabel}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {[...groupMembers]
                  .sort((a, b) => {
                    const byName = a.display_name.localeCompare(b.display_name, "ja");
                    return byName !== 0 ? byName : a.id - b.id;
                  })
                  .map((m) => {
                  const alreadyAdded = relations.some(
                    (r) =>
                      r.target_character_id === m.id ||
                      r.target_name.trim().toLowerCase() === m.display_name.trim().toLowerCase(),
                  );
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={alreadyAdded}
                      onClick={() => addGroupMemberRelation(m)}
                      className="rounded-full px-3 py-1.5 text-xs font-bold disabled:opacity-50"
                      style={{
                        background: alreadyAdded ? "var(--surface)" : "var(--accent-soft)",
                        color: alreadyAdded ? "var(--dim)" : "var(--accent)",
                        border: "1px solid var(--border)",
                      }}
                    >
                      {alreadyAdded ? `✓ ${m.display_name}` : `+ ${m.display_name}`}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div className="flex flex-col gap-3">
            {relations.map((r, i) => {
              const selectValue =
                r.target_character_id != null && registeredCharById.has(r.target_character_id)
                  ? String(r.target_character_id)
                  : "";
              const targetDeleted =
                r.target_character_id != null &&
                homeCharsQuery.data != null &&
                !registeredCharById.has(r.target_character_id);
              return (
                <div key={relationKeys[i] ?? i} className="rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label={T.settingsEdit.relationsSelectAria(i)}
                      value={selectValue}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (!val) {
                          updateRelation(i, { target_character_id: null });
                          return;
                        }
                        const id = Number(val);
                        const found = registeredCharById.get(id);
                        if (found) {
                          updateRelation(i, {
                            target_character_id: found.id,
                            target_name: found.display_name,
                          });
                        }
                      }}
                      className="min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
                      style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    >
                      <option value="">{T.settingsEdit.relationsSelectPlaceholder}</option>
                      {relationCharGroups.map((group) => (
                        <optgroup key={group.key} label={group.label}>
                          {group.chars.map((c) => (
                            <option key={`${group.key}-${c.id}`} value={String(c.id)}>
                              {c.display_name}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <button
                      type="button"
                      aria-label={T.settingsEdit.relationsMoveUpAria(i)}
                      disabled={i === 0}
                      onClick={() => moveRelation(i, -1)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base font-bold disabled:opacity-30"
                      style={{ background: "var(--surface)", color: "var(--text)" }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={T.settingsEdit.relationsMoveDownAria(i)}
                      disabled={i === relations.length - 1}
                      onClick={() => moveRelation(i, 1)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base font-bold disabled:opacity-30"
                      style={{ background: "var(--surface)", color: "var(--text)" }}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      aria-label={T.settingsEdit.relationsDeleteAria(i)}
                      onClick={() => {
                        setRelations((prev) => prev.filter((_, j) => j !== i));
                        setRelationKeys((prev) => prev.filter((_, j) => j !== i));
                      }}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-base"
                      style={{ background: "var(--surface)", color: "var(--danger)" }}
                    >
                      ×
                    </button>
                  </div>
                  <input
                    aria-label={T.settingsEdit.relationsTargetNameAria(i)}
                    value={r.target_name}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      const linked = r.target_character_id != null ? registeredCharById.get(r.target_character_id) : null;
                      const keepId = linked && linked.display_name === nextName ? r.target_character_id : null;
                      updateRelation(i, { target_name: nextName, target_character_id: keepId });
                    }}
                    placeholder={T.settingsEdit.relationsTargetNamePlaceholder}
                    className="mt-2 w-full rounded-xl px-3 py-2 text-sm font-bold"
                    style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                  />
                  {targetDeleted && (
                    <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                      {T.settingsEdit.relationsUnlinkedNote}
                    </p>
                  )}
                  <textarea
                    aria-label={T.settingsEdit.relationsAttitudeAria(i)}
                    value={r.attitude}
                    onChange={(e) => updateRelation(i, { attitude: e.target.value })}
                    rows={2}
                    placeholder={T.settingsEdit.relationsAttitudePlaceholder}
                    className="mt-2 w-full rounded-xl px-3 py-2 text-sm"
                    style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                  />
                  <label className="mt-2 flex items-start gap-2 text-xs" style={{ color: "var(--text)" }}>
                    <input
                      type="checkbox"
                      checked={r.always_include}
                      onChange={(e) => updateRelation(i, { always_include: e.target.checked })}
                      className="mt-0.5 shrink-0"
                    />
                    <span>
                      <span className="font-bold">{T.settingsEdit.relationsAlwaysInclude}</span>
                      <span className="block text-[11px]" style={{ color: "var(--dim)" }}>
                        {T.settingsEdit.relationsAlwaysIncludeNote}
                      </span>
                    </span>
                  </label>
                </div>
              );
            })}
            <button
              type="button"
              onClick={() => {
                setRelations((prev) => [
                  ...prev,
                  { target_name: "", target_character_id: null, attitude: "", always_include: false },
                ]);
                setRelationKeys((prev) => [...prev, nextRelKeyRef.current++]);
              }}
              className="self-start rounded-full px-4 py-2 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.settingsEdit.addRelation}
            </button>
          </div>
        </div>
      </CollapsibleFrame>

      <CollapsibleFrame
        title={T.settingsEdit.sectionFlavor}
        summary={
          traits.length > 0 || showVideoNotes ? (
            <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
              {[
                traits.length > 0 ? T.settingsEdit.foldCount(traits.length) : null,
                showVideoNotes ? T.settingsEdit.supplementExists : null,
              ].filter(Boolean).join("・")}
            </span>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3">
          <EditSliderField
            label={T.settingsEdit.labelFlavorLevel}
            fieldProps={F.flavor_level}
            value={flavorLevel}
            onChange={setFlavorLevel}
            valueLabel={`${flavorLevel}/5 ${T.settingsEdit.flavorLevelDescriptions[flavorLevel] ?? ""}`}
            note={T.settingsEdit.flavorLevelNote}
          />
          <p className="text-xs" style={{ color: "var(--dim)" }}>{T.settingsEdit.traitsExampleNote}</p>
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
                    placeholder={T.settingsEdit.traitExamplesPlaceholder}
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
                <div className="mt-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                      {T.settingsEdit.traitFrequencyLabel}
                    </span>
                    <span className="text-xs font-bold" style={{ color: "var(--accent)" }}>
                      {t.frequency === null
                        ? `${flavorLevel}/5`
                        : `${t.frequency}/5 ${T.settingsEdit.flavorLevelDescriptions[t.frequency] ?? ""}`}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {(
                      [
                        {
                          follow: true,
                          label: `${T.settingsEdit.traitFrequencyFollow}（${flavorLevel}/5）`,
                        },
                        { follow: false, label: T.settingsEdit.traitFrequencyCustom },
                      ] as const
                    ).map(({ follow, label }) => {
                      const active = follow ? t.frequency === null : t.frequency !== null;
                      return (
                        <button
                          key={follow ? "follow" : "custom"}
                          type="button"
                          aria-label={T.settingsEdit.traitFrequencyAria(i, label)}
                          aria-pressed={active}
                          onClick={() =>
                            updateTrait(
                              i,
                              follow
                                ? { frequency: null }
                                : { frequency: t.customFrequency },
                            )
                          }
                          className="rounded-full px-2.5 py-1 text-xs font-bold"
                          style={{
                            background: active ? "var(--accent-bg)" : "var(--surface)",
                            color: active ? "var(--on-accent)" : "var(--text)",
                            border: "1px solid var(--border)",
                          }}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  {t.frequency !== null && (
                    <input
                      {...F.flavor_level}
                      type="range"
                      aria-label={T.settingsEdit.traitFrequencySliderAria(i)}
                      value={t.frequency}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        updateTrait(i, { frequency: v, customFrequency: v });
                      }}
                      className="mt-1 w-full"
                      style={{ accentColor: "var(--accent)" }}
                    />
                  )}
                </div>
                <div className="mt-3">
                  <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                    {T.settingsEdit.traitScenesLabel}
                  </span>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {[...FLAVOR_SCENE_PRESETS, ...t.customScenes].map((scene) => {
                      const active = t.scenes.includes(scene);
                      const atLimit = !active && t.scenes.length >= TRAIT_SCENES_MAX;
                      return (
                        <button
                          key={scene}
                          type="button"
                          aria-label={T.settingsEdit.traitSceneAria(i, scene, active)}
                          aria-pressed={active}
                          disabled={atLimit}
                          onClick={() =>
                            updateTrait(i, {
                              scenes: active
                                ? t.scenes.filter((s) => s !== scene)
                                : [...t.scenes, scene],
                            })
                          }
                          className="rounded-full px-2.5 py-1 text-xs font-bold disabled:opacity-40"
                          style={{
                            background: active ? "var(--accent-bg)" : "var(--surface)",
                            color: active ? "var(--on-accent)" : "var(--text)",
                            border: "1px solid var(--border)",
                          }}
                        >
                          {scene}
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      aria-label={T.settingsEdit.traitSceneInputAria(i)}
                      value={t.sceneInput}
                      maxLength={100}
                      onChange={(e) => updateTrait(i, { sceneInput: e.target.value })}
                      onKeyDown={(e) => {
                        // Enterで追加する。日本語入力の変換確定Enterでは追加しない。
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          addTraitScene(i);
                        }
                      }}
                      placeholder={T.settingsEdit.traitSceneInputPlaceholder}
                      className="min-w-0 flex-1 rounded-xl px-3 py-2 text-sm"
                      style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    />
                    <button
                      type="button"
                      aria-label={T.settingsEdit.traitSceneAddAria(i)}
                      disabled={!t.sceneInput.trim()}
                      onClick={() => addTraitScene(i)}
                      className="shrink-0 rounded-full px-3 py-2 text-sm font-bold disabled:opacity-40"
                      style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    >
                      {T.settingsEdit.traitSceneAdd}
                    </button>
                  </div>
                  {t.scenes.length >= TRAIT_SCENES_MAX && (
                    <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                      {T.settingsEdit.traitScenesLimit}
                    </p>
                  )}
                </div>
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                setTraits((prev) => [
                  ...prev,
                  {
                    id: "",
                    label: "",
                    examplesText: "",
                    enabled: true,
                    frequency: null,
                    customFrequency: flavorLevel,
                    scenes: [],
                    customScenes: [],
                    sceneInput: "",
                  },
                ])
              }
              className="self-start rounded-full px-4 py-2 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.settingsEdit.addTrait}
            </button>
          </div>
          {showVideoNotes && (
            <EditAreaField label={T.settingsEdit.labelVideoNotes} fieldProps={F.video_notes} value={videoNotes} onChange={setVideoNotes} rows={4} placeholder={T.settingsEdit.placeholderVideoNotes} />
          )}
        </div>
      </CollapsibleFrame>

      <CollapsibleFrame
        title={T.settingsEdit.sectionDetail}
        open={openDetail}
        onOpenChange={setOpenDetail}
        summary={
          <>
            <FieldTag text={T.settingsEdit.tagNotForGeneration} />
            {THEME_COLOR_RE.test(themeColor.trim()) && (
              <span
                aria-hidden="true"
                className="h-4 w-4 shrink-0 rounded-full"
                style={{ background: themeColor.trim(), border: "1px solid var(--border)" }}
              />
            )}
            {memoCount > 0 && (
              <span className="text-xs font-bold" style={{ color: "var(--dim)" }}>
                {T.settingsEdit.foldCount(memoCount)}
              </span>
            )}
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <ThemeColorField fieldProps={F.theme_color} value={themeColor} onChange={setThemeColor} />
          <EditAreaField label={T.settingsEdit.labelLinks} value={linksText} onChange={setLinksText} rows={3} placeholder={T.settingsEdit.placeholderLinks} />
          <EditAreaField label={T.settingsEdit.labelLinkSummary} fieldProps={F.link_summary} value={linkSummary} onChange={setLinkSummary} rows={4} placeholder={T.settingsEdit.placeholderLinkSummary} />
          <EditAreaField label={T.settingsEdit.labelVideoUrls} value={videoUrlsText} onChange={setVideoUrlsText} rows={3} placeholder={T.settingsEdit.placeholderVideoUrls} />
        </div>
      </CollapsibleFrame>

      {error && <p className="text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      {onOpenReview && (
        <button
          type="button"
          onClick={onOpenReview}
          className="w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.settingsEdit.reviewButton}
        </button>
      )}
      <div className="flex gap-3">
        {/* 手動作成（isCreate）はページ上部に戻る操作があるため、
            下のキャンセルは出さず作成ボタンだけにする。 */}
        {!isCreate && (
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.cancel}
          </button>
        )}
        {/* 新規作成で名前が空の間は押しても効果が無いため、
            グレーアウトして押せなくする。名前を入れると色が戻る。 */}
        <button
          type="button"
          onClick={submit}
          disabled={save.isPending || ((isCreate || isDraftEdit) && !name.trim())}
          className={`flex-1 rounded-full px-4 py-2.5 font-bold ${(isCreate || isDraftEdit) && !name.trim() ? "" : "disabled:opacity-50"}`}
          style={
            (isCreate || isDraftEdit) && !name.trim()
              ? { background: "var(--surface-alt)", color: "var(--dim)" }
              : { background: "var(--accent-bg)", color: "#fff" }
          }
        >
          {isDraftEdit
            ? save.isPending
              ? T.characterAutoCreate.editSaving
              : (submitLabel ?? T.common.save)
            : isCreate
              ? save.isPending
                ? T.createCharacter.submitting
                : T.createCharacter.submit
              : save.isPending
                ? T.common.saving
                : T.common.save}
        </button>
      </div>
      {/* 保存の注記は保存ボタンの下に、未保存の変更がある時だけ出す。
新規作成には出さない。 */}
      {!isCreate && !isDraftEdit && isDirty && (
        <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.settingsEdit.saveNote}
        </p>
      )}
    </div>
  );
}

/** 設定を編集するシート（設定メニューから開く）。旧「概要を確認する」画面は
 * この画面へ統合した: 概要（表示名・元の名前・取り込み元ID・登録日時）を
 * 上部に表示し、その下に編集フォームを置く。生成に使われる設定本文
 * （出力）は場所を取るため常時表示せず、「出力を確認する」ボタンを
 * 押した時だけ広げる。レビュー関連の項目（設定全体へのレビュー）は本体
 * フォームには置かず、保存ボタンの上の「レビュー」ボタンからレビューの
 * 画面（CharacterReviewSheet）へ移動して扱う。
 * 下余白は他のウィンドウと同じく Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照。レビュー画面も同じ）。
 * 入口は一覧セルの設定メニューのほか、チャット画面のキャラ
 * アイコンのタップ（1対1・グループ共通）。
 * ウィンドウの外（背景）を押しても閉じる（×と同じく未保存の入力は破棄される。閉じる判定は useBackdropClose）。
 * レビュー画面を開いている間はレビュー側の背景が上に重なるため、
 * 外側を押してもこのシートは閉じない。 */
export function CharacterSettingsEditSheet({
  character,
  groupMembers,
  onClose,
}: {
  character: CharacterSettingsTarget;
  groupMembers?: { id: number; display_name: string }[];
  onClose: () => void;
}) {
  const [formDirty, setFormDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const requestClose = () => {
    if (formDirty) setConfirmClose(true);
    else onClose();
  };
  const backdropClose = useBackdropClose(requestClose);
  const [showOutput, setShowOutput] = useState(false);
  const [showReview, setShowReview] = useState(false);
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
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.settingsEdit.sheetAria(character.display_name)}
      {...backdropClose}
    >
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.settingsEdit.title} closeAria={T.common.close} onClose={requestClose} />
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
                </div>
              )}
            </div>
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
              onClick={() => setShowReview(true)}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.settingsEdit.reviewButton}
            </button>
          </>
        )}
        {q.data && q.data.editable && (
          <div className="mt-3">
            <CharacterSettingsEditForm
              character={character}
              initial={q.data}
              groupMembers={groupMembers}
              onClose={requestClose}
              onSaved={() => onClose()}
              onOpenReview={() => setShowReview(true)}
              onDirtyChange={setFormDirty}
            />
          </div>
        )}
      </div>
      {showReview && (
        <CharacterReviewSheet
          character={character}
          onBack={() => setShowReview(false)}
        />
      )}
      {confirmClose && (
        <ConfirmSheet
          title="未保存の変更があります"
          body="編集した内容は保存されていません。このまま閉じて破棄しますか？"
          confirmLabel="破棄して閉じる"
          onConfirm={() => {
            setConfirmClose(false);
            onClose();
          }}
          onCancel={() => setConfirmClose(false)}
        />
      )}
    </div>
  );
}

/** キャラクターを手動で作成するフォーム（キャラ追加ページの
 * 「手動で作成する」から開く）。「設定を編集する」と同じ項目
 * フォーマットのフォームを使い、名前だけ必須で作成できる。
 * 作成したキャラは取り込みで追加したキャラと同じ扱い。
 * ページの見出し・戻る操作は呼び出し側（キャラ追加ページ）が持つ
 * （下のキャンセルは出さない）。保存成功は一覧へ戻る。 */
export function CharacterCreateForm({
  onSaved,
  initialInput,
  onInputChange,
}: {
  onSaved: (name: string) => void;
  /** 復帰した入力途中の内容（追加ページの控え）。 */
  initialInput?: ManualCreateInput | null;
  /** 入力が変わるたび現在の内容を渡す（控えの保存用）。 */
  onInputChange?: (input: ManualCreateInput) => void;
}) {
  return (
    <CharacterSettingsEditForm
      character={null}
      initial={EMPTY_SETTINGS_FORM}
      onClose={() => onSaved("")}
      onSaved={onSaved}
      initialInput={initialInput}
      onInputChange={onInputChange}
    />
  );
}

/** キャラクター自動作成の下書きを手で直すフォーム（確認画面から開く）。
 * 「設定を編集する」と同じ項目フォーマットで、保存先は下書き
 * （updateCharacterCreateDraftProfile）へ呼び出し側が渡す。 */
export function CharacterDraftEditForm({
  initial,
  onCancel,
  onSaved,
  onSaveFields,
}: {
  initial: SettingsFormInitial;
  onCancel: () => void;
  onSaved: () => void;
  onSaveFields: (fields: SettingsFormFields) => Promise<void>;
}) {
  return (
    <CharacterSettingsEditForm
      character={null}
      initial={initial}
      onClose={onCancel}
      onSaved={onSaved}
      onSaveFields={onSaveFields}
      submitLabel={T.characterAutoCreate.editSave}
    />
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
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={texts.title} closeAria={T.common.close} onClose={onClose} />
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
            style={{ background: "var(--accent-bg)" }}
          >
            {rename.isPending ? T.common.saving : T.common.change}
          </button>
        </div>
      </div>
    </div>
  );
}

export function RenameCharacterSheet({ character, onClose }: { character: CharacterSettingsTarget; onClose: () => void }) {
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
