import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { EngineWarning, ModelPicker } from "./engine-picker";
import { LastReadNovelFooter, NovelCompletionNotices, NovelListSection } from "./novel";
import { charMatchesFilter, CategoryFilterSelect, CategoryManageSheet, CategoryAssignSheet } from "./categories";
import type { CategoryItem, CategoryFilter } from "./categories";
import { MenuSheet, CharacterCellMenuPopover, CellMenuPopover, popoverIcons } from "./character-menu";
import type { PopoverAnchor } from "./character-menu";
import { ImageEditSheet } from "./image-edit";
import { SchedulingSection, ScheduleEditSheet } from "./scheduling";
import { CharacterSettingsEditSheet, RenameCharacterSheet } from "./settings-form";
import { deviceKey, sortCharactersBy, categoryOccurrencesBy, saveFile, exportFolderName, imageExtFromMime, buildZipBlob, errMsg, useImportStatus, normalizeKanaForSearch, formatElapsed, elapsedSecondsSince, scrollToPageTop, FIELDS } from "./shared";
import type { CharSort, GroupItem, CharacterItem, SaveFileResult, View, ScheduleItem, GlobalSettings, Home, HomeTab } from "./shared";
import { ConfirmSheet, SheetHeader, TopActionBar, useBackdropClose } from "./sheets";
import { ReviewApprovalCells } from "./review";
import { ImportApprovalCell } from "./import-approval";
import { CharacterCreateCells } from "./character-auto-create";
import { CharacterCheckList, SelectedCharacterIcons, autoFrameActive, Avatar, UnreadBadge, AutoRemainingBadge, ScheduleBadge, StatusBadge, VoiceGeneratingBadge, UnrepliedBadge, PageNav, LoadingIndicator, ListRefreshOverlay } from "./widgets";
import { CharacterVoiceSheet, VoiceGlobalSettings } from "./voice";
import { clearHomeSnapshots, listSnapshotInitialData, readListSnapshot, usePersistListSnapshot, writeListSnapshot } from "./list-snapshot";
import type { SchedulesData } from "./shared";


// localStorage は埋め込み表示で
// 保持されず実質的に初期値しか返さなかったため、その読み書きを撤去しても
// 表示の挙動は変わらない。セッション内ストアは、画面遷移で HomeView が
// アンマウントされても選択が失われず、一覧へ戻った時に即座にその並びで
// 表示するために残す。永続化の正はサーバ値で、
// 一覧データ取得後に（この画面で変更していなければ）反映される。
let sessionSort: CharSort | null = null;

// グループ一覧のページ位置。画面遷移で失われないようセッション内に保持する。
// null は未設定で、再起動直後は前回表示の控えの条件を引き継ぐ（下記）。
let sessionGroupPage: number | null = null;

// グループ一覧の「お気に入りのみ表示」絞り込み。既定は OFF
// （全件表示、従来どおり）。画面遷移で失われないようセッション内に保持する。
let sessionGroupFavoritesOnly: boolean | null = null;

// 個人一覧の「お気に入りのみ表示」絞り込み。既定は OFF。セッション内に保持する。
let sessionCharFavoritesOnly: boolean | null = null;

// 個人一覧のページ位置（50人/ページ）。50人以下では
// ページ送り自体を出さない。画面遷移で失われないようセッション内に保持する。
let sessionCharPage: number | null = null;

// カテゴリ順の区画の折りたたみ。既定は全区画
// 展開で、閉じた区画のキー（カテゴリIDの文字列、未分類は "none"）だけを
// 持つ。画面遷移で失われないようセッション内に保持する（サーバ保存はしない）。
let sessionCollapsedCategorySections: ReadonlySet<string> = new Set();

// 一覧上部のタブ（個人 / グループ）。選択中タブのチャットだけを一覧に表示する。
// 画面遷移で失われないようセッション内に保持する。
let sessionHomeTab: HomeTab = "personal";

// 個人タブの初回表示:
// 全件取得（listHome）の完了を待たず、サーバが最終表示順のまま返す
// listHomeCharacters を小さな単位で取得し、届いた分から表示する。
// 初回は画面上部だけ先に描画し、残りと定期更新は表示ページ内に限定する。
// 1ページは50人で、初回は8人→残り42人の2単位に分ける。
const CHAR_CHUNK_FIRST = 8;
const CHAR_PAGE_SIZE = 50;
const CHAR_CHUNK_STEP = CHAR_PAGE_SIZE - CHAR_CHUNK_FIRST;

// グループ一覧の1ページの件数。逐次表示（listHomeGroups）も
// 表示中ページ分だけをこの件数で取得する。
const GROUP_PAGE_SIZE = 10;

// 一覧へ戻った時の即表示用の控え（list-snapshot.ts）。
// ページ人数をキーに含め、人数を変えた時に古い切り分けの
// 控えを読み捨てる。控えは初期表示専用で、戻るたびに
// 表示ページ分だけを裏で取り直して差し替える。
const PERSONAL_SNAPSHOT_KEY = `personal-page${CHAR_PAGE_SIZE}`;
const GROUP_SNAPSHOT_KEY = `group-page${GROUP_PAGE_SIZE}`;

/** 逐次取得の条件。sort が undefined の時は保存済みの表示設定を
 * サーバ側で使う（初回表示で画面がまだ設定を知らないため）。 */
type ChunkParams = {
  search: string;
  categoryFilter: CategoryFilter;
  favoritesOnly: boolean;
  sort: CharSort | undefined;
  // 表示中のページ（0始まり）。逐次取得はこのページの範囲だけを取る。
  page: number;
};

/** 逐次取得の途中状態。items は最終表示順の先頭から届いた分。 */
type ChunkLoad = {
  params: ChunkParams;
  items: CharacterItem[];
  total: number | null;
  totalCharacters: number | null;
  categories: CategoryItem[];
  prefs: { sort: CharSort } | null;
  done: boolean;
  failed: boolean;
};

/** 個人一覧の控え。戻った時に復元される条件（検索なし・
 * カテゴリ絞り込みなし）で表示し終えたページだけを残す。
 * 検索・絞り込み中の表示は控えを上書きしないため、検索したまま
 * 離れて戻っても、検索なしの一覧が即表示される。 */
type PersonalSnapshot = {
  favoritesOnly: boolean;
  sort: CharSort;
  page: number;
  items: CharacterItem[];
  total: number;
  totalCharacters: number;
  categories: CategoryItem[];
};

function isPersonalSnapshot(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<PersonalSnapshot>;
  return (
    typeof s.favoritesOnly === "boolean" &&
    (s.sort === "newest" || s.sort === "gojuon" || s.sort === "category") &&
    typeof s.page === "number" &&
    Array.isArray(s.items) &&
    s.items.length <= CHAR_PAGE_SIZE &&
    s.items.every(
      (c) =>
        c != null &&
        typeof c.id === "number" &&
        typeof c.display_name === "string" &&
        Array.isArray(c.category_ids),
    ) &&
    typeof s.total === "number" &&
    typeof s.totalCharacters === "number" &&
    Array.isArray(s.categories)
  );
}

/** グループ一覧の控え（表示し終えたページ分）。 */
type GroupSnapshot = {
  page: number;
  favoritesOnly: boolean;
  items: GroupItem[];
  total: number;
  totalCharacters: number;
};

function isGroupSnapshot(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<GroupSnapshot>;
  return (
    typeof s.page === "number" &&
    typeof s.favoritesOnly === "boolean" &&
    Array.isArray(s.items) &&
    s.items.length <= GROUP_PAGE_SIZE &&
    s.items.every(
      (g) =>
        g != null &&
        typeof g.id === "number" &&
        typeof g.name === "string" &&
        Array.isArray(g.member_image_urls),
    ) &&
    typeof s.total === "number" &&
    typeof s.totalCharacters === "number"
  );
}

/** グループ一覧の各行の「⋯」から開く吹き出し。
 * 個人タブのセルと同じ Discord 風の形で、項目は「お気に入りに
 * 登録／解除」（グループチャット内と同じ文言・アイコン）と赤字の
 * 「削除」。実際の削除は呼び出し側が既存の確認ダイアログを挟んでから
 * deleteGroup を呼ぶ。 */
function GroupListMenuPopover({
  group,
  anchor,
  onClose,
  onDelete,
  favoriteDisabled,
  onToggleFavorite,
}: {
  group: GroupItem;
  anchor: PopoverAnchor;
  onClose: () => void;
  onDelete: () => void;
  favoriteDisabled?: boolean;
  onToggleFavorite: () => void;
}) {
  return (
    <CellMenuPopover
      ariaLabel={T.home.groupMenuAria(group.name)}
      anchor={anchor}
      anchorId={`group-${group.id}`}
      items={[
        {
          label: group.is_favorite ? T.favorite.remove : T.favorite.add,
          icon: group.is_favorite ? popoverIcons.favoriteRemove : popoverIcons.favoriteAdd,
          disabled: favoriteDisabled,
          onSelect: onToggleFavorite,
        },
        { label: T.home.groupDelete, icon: popoverIcons.delete, onSelect: onDelete, danger: true },
      ]}
      onClose={onClose}
    />
  );
}

/** 個人タブの「設定」メニュー（旧「その他」）。項目は今後ここへ追加していく。
 * テーマカラーはここから開く。
 * アバター管理からの一括取り込みはここには置かず、「追加」→
 * 「取り込んで作成」の展開の中に置く（キャラが居ない時の一覧の
 * ボタンは従来通り）。 */
function OtherMenuSheet({ onClose, onExportCharacters, onCategoryManage, onThemeColor }: { onClose: () => void; onExportCharacters: () => void; onCategoryManage: () => void; onThemeColor: () => void }) {
  const items: { label: string; description: string; onSelect: () => void; disabled?: boolean }[] = [
    { label: T.home.themeColor, description: T.home.themeColorDesc, onSelect: onThemeColor },
    { label: T.home.exportCharacters, description: T.home.exportCharactersDesc, onSelect: onExportCharacters },
    { label: T.categoryManage.title, description: T.home.categoryManageDesc, onSelect: onCategoryManage },
  ];
  return (
    <MenuSheet title={T.home.otherMenuTitle} ariaLabel={T.home.otherMenuAria} items={items} onClose={onClose} />
  );
}

/** グループタブの「設定」シート。
 * 個人タブの「設定」と同じ形のボタンから開く。保存先は従来通り
 * 全体設定（saveGlobalSettings）の group_auto_delete_enabled /
 * group_retention_days で、削除の判定・除外（お気に入り等）も従来通り。 */
function GroupOtherSheet({ autoDelete, retentionDays, disabled, saveFailed, onChangeAutoDelete, onChangeRetention, onClose }: { autoDelete: boolean; retentionDays: GlobalSettings["group_retention_days"]; disabled: boolean; saveFailed: boolean; onChangeAutoDelete: (v: boolean) => void; onChangeRetention: (v: GlobalSettings["group_retention_days"]) => void; onClose: () => void }) {
  const backdropClose = useBackdropClose(onClose);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.home.otherMenuAria}
      {...backdropClose}
    >
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.home.otherMenuTitle} closeAria={T.common.close} onClose={onClose} />
        <h3 className="mt-4 text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.groupRetention}</h3>
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.home.groupRetentionDesc}
        </p>
        <label className="mt-4 flex items-start gap-3">
          <input
            type="checkbox"
            checked={autoDelete}
            disabled={disabled}
            onChange={(e) => onChangeAutoDelete(e.target.checked)}
            aria-label={T.home.groupAutoDelete}
            className="mt-0.5 h-5 w-5 shrink-0"
            style={{ accentColor: "var(--accent)" }}
          />
          <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.groupAutoDelete}</span>
        </label>
        <div className="mt-3 flex flex-wrap items-center gap-2 pl-8">
          <label className="text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="group-retention-days">{T.home.groupRetentionPeriod}</label>
          <select
            id="group-retention-days"
            aria-label={T.home.groupRetention}
            value={retentionDays}
            disabled={disabled}
            onChange={(e) => onChangeRetention(Number(e.target.value) as GlobalSettings["group_retention_days"])}
            className="rounded-full px-3 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            {[7, 30, 60, 90, 180].map((days) => (
              <option key={days} value={days}>{T.home.groupRetentionDays(days)}</option>
            ))}
          </select>
        </div>
        {saveFailed && (
          <p className="mt-3 text-xs font-bold" role="alert" style={{ color: "var(--danger)" }}>{T.home.globalSettingsSaveFailed}</p>
        )}
        <button
          type="button"
          onClick={onClose}
          className="mt-5 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.common.close}
        </button>
      </div>
    </div>
  );
}

/** テーマカラーの選択シート（個人タブ「設定」→「テーマカラー」）。
 * 選んだ瞬間にアプリ全体へ反映され、選択はサーバに保存される。 */
function ThemeColorSheet({
  value,
  disabled,
  saveFailed,
  onChange,
  onClose,
}: {
  value: GlobalSettings["theme_color"];
  disabled: boolean;
  saveFailed: boolean;
  onChange: (v: GlobalSettings["theme_color"]) => void;
  onClose: () => void;
}) {
  const options: { value: GlobalSettings["theme_color"]; label: string }[] = [
    { value: "default", label: T.home.themeColorDefault },
    { value: "light", label: T.home.themeColorLight },
    { value: "light2", label: T.home.themeColorLight2 },
    { value: "dark", label: T.home.themeColorDark },
    { value: "dark2", label: T.home.themeColorDark2 },
  ];
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.home.themeColor}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.home.themeColor} closeAria={T.common.close} onClose={onClose} />
        <div className="mt-4 flex flex-col gap-2" role="radiogroup" aria-label={T.home.themeColor}>
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={value === o.value}
              disabled={disabled}
              onClick={() => onChange(o.value)}
              className="flex w-full items-center justify-between rounded-2xl px-4 py-3 text-left font-bold disabled:opacity-50"
              style={{
                background: "var(--surface-alt)",
                color: "var(--text)",
                border: value === o.value ? "2px solid var(--accent)" : "2px solid transparent",
              }}
            >
              <span>{o.label}</span>
              {value === o.value && <span aria-hidden="true" style={{ color: "var(--accent)" }}>✓</span>}
            </button>
          ))}
        </div>
        {saveFailed && (
          <p className="mt-3 text-xs font-bold" role="alert" style={{ color: "var(--danger)" }}>{T.home.globalSettingsSaveFailed}</p>
        )}
        <button
          type="button"
          onClick={onClose}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.common.close}
        </button>
      </div>
    </div>
  );
}

/** キャラ情報の出力シート。キャラを複数選択できる。1人だけの時は
 * zip に入れず「キャラ名.json」単体で出力し、複数の時は「キャラ名.json」
 * をまとめた zip で出力する。「画像も書き出す」がオンの時は、各キャラの
 * フォルダへ character.json と画像ファイルを入れた zip で出力する
 * （1人で画像が取得できなかった時だけ、JSON 単体に落とす）。
 * 一覧の並びは個人チャット一覧で現在設定されている並び方（sort）に一致させ、
 * 他のキャラ選択画面と同じカテゴリ絞り込みも持つ。絞り込みで隠れたキャラの
 * 選択状態は保持する（selected は表示対象とは独立に保持される）。 */
function CharacterExportSheet({ characters, categories, sort, onClose }: { characters: CharacterItem[]; categories: CategoryItem[]; sort: CharSort; onClose: () => void }) {
  const [step, setStep] = useState<1 | 2>(1);
  const [selected, setSelected] = useState<number[]>([]);
  const [includeImages, setIncludeImages] = useState(false);
  const [error, setError] = useState("");
  // ファイル保存も共有も使えない端末向けのフォールバック: JSON単体（1人）の
  // 出力の時だけ、JSON本文をそのまま表示してコピーできるようにする
  // （それ以外は zip がバイナリのため対象外で、保存失敗はエラー表示にする）。
  const [fallbackJson, setFallbackJson] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState("");
  const [catFilter, setCatFilter] = useState<CategoryFilter>("all");
  const visibleCharacters = sortCharactersBy(
    characters.filter((c) => charMatchesFilter(c, categories, catFilter)),
    sort,
    categories.map((c) => ({ id: c.id, parentId: c.parent_id ?? null })),
  );
  const toggle = (id: number) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const copyFallback = async () => {
    if (fallbackJson === null) return;
    try {
      await navigator.clipboard.writeText(fallbackJson);
      setCopyMsg(T.characterExport.exportCopied);
    } catch {
      setCopyMsg(T.characterExport.exportCopyFailed);
    }
  };
  const runExport = useMutation({
    // 保存は全体ログのダウンロードと同じ saveFile を使う（iOS では通常の
    // ダウンロードが効かないため、共有対応端末では共有シート経由で保存する）。
    // 戻り値は保存結果と、保存できなかった時のフォールバック用 JSON 本文。
    mutationFn: async (): Promise<{ result: SaveFileResult; fallbackJson: string | null }> => {
      const res = await api.exportCharactersData({ character_ids: selected });
      const enc = new TextEncoder();
      const byId = new Map(characters.map((c) => [c.id, c]));
      // 画像なし: 1人だけなら zip に入れず「キャラ名.json」単体で保存し、
      // 複数ならフォルダ分けせず「キャラ名.json」をまとめた zip にする
      // （同名は連番で分ける）。
      if (!includeImages) {
        const only = res.items.length === 1 ? res.items[0] : undefined;
        if (only) {
          const result = await saveFile(
            new Blob([only.json], { type: "application/json" }),
            `${exportFolderName(only.display_name)}.json`,
          );
          return { result, fallbackJson: only.json };
        }
        const usedNames = new Set<string>();
        const entries: { name: string; data: Uint8Array }[] = [];
        for (const item of res.items) {
          const base = exportFolderName(item.display_name);
          let fileBase = base;
          for (let n = 2; usedNames.has(fileBase); n++) fileBase = `${base} (${n})`;
          usedNames.add(fileBase);
          entries.push({ name: `${fileBase}.json`, data: enc.encode(item.json) });
        }
        const result = await saveFile(buildZipBlob(entries), "characters.zip");
        return { result, fallbackJson: null };
      }
      // 画像あり: 従来通り「キャラ名」フォルダに character.json と画像を入れる。
      const usedFolders = new Set<string>();
      const entries: { name: string; data: Uint8Array }[] = [];
      for (const item of res.items) {
        const base = exportFolderName(item.display_name);
        let folder = base;
        for (let n = 2; usedFolders.has(folder); n++) folder = `${base} (${n})`;
        usedFolders.add(folder);
        entries.push({ name: `${folder}/character.json`, data: enc.encode(item.json) });
        const ch = byId.get(item.character_id);
        if (ch?.image_url) {
          try {
            const r = await fetch(ch.image_url);
            if (r.ok) {
              const buf = new Uint8Array(await r.arrayBuffer());
              const ext = imageExtFromMime(r.headers.get("content-type") ?? "");
              entries.push({ name: `${folder}/character.${ext}`, data: buf });
            }
          } catch {
            // 画像が取得できないキャラは JSON だけを入れる。
          }
        }
      }
      // 1人で画像が取得できなかった時は、JSON だけの zip にせず
      // 「キャラ名.json」単体で保存する（保存失敗時の本文表示も付ける）。
      const only = res.items.length === 1 ? res.items[0] : undefined;
      if (only && entries.length === 1) {
        const result = await saveFile(
          new Blob([only.json], { type: "application/json" }),
          `${exportFolderName(only.display_name)}.json`,
        );
        return { result, fallbackJson: only.json };
      }
      // 1人（画像入り）の zip は中身が分かるよう「キャラ名.zip」にする。
      const zipName = only ? `${exportFolderName(only.display_name)}.zip` : "characters.zip";
      const result = await saveFile(buildZipBlob(entries), zipName);
      return { result, fallbackJson: null };
    },
    onSuccess: ({ result, fallbackJson: fb }) => {
      if (result === "shared" || result === "downloaded") {
        setError("");
        setFallbackJson(null);
        setCopyMsg("");
        onClose();
        return;
      }
      // 共有シートを自分で閉じた場合は失敗ではないので、シートを開いたままにする。
      if (result === "cancelled") return;
      // 保存も共有もできなかった場合: JSON単体なら本文表示へフォールバックし、
      // zip の時はエラー表示にする。
      if (fb !== null) {
        setError("");
        setFallbackJson(fb);
        setCopyMsg("");
      } else {
        setError(T.characterExport.saveFailed);
      }
    },
    onError: (e) => setError(errMsg(e, T.characterExport.failed)),
  });
  const doExport = () => {
    if (selected.length < 1) { setError(T.characterExport.selectRequired); setStep(1); return; }
    setError("");
    setFallbackJson(null);
    setCopyMsg("");
    runExport.mutate();
  };
  const goNext = () => {
    if (selected.length < 1) { setError(T.characterExport.selectRequired); return; }
    setError("");
    setStep(2);
  };
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.characterExport.title}>
      <div className="flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl" style={{ background: "var(--surface)" }}>
        {step === 1 ? (
          <TopActionBar
            title={T.characterExport.title}
            stepLabel={`${T.common.stepIndicator(1, 2)} ${T.common.stepCharacters}`}
            leftLabel={T.common.cancel}
            onLeft={onClose}
            rightLabel={T.common.next}
            onRight={goNext}
            rightDisabled={selected.length < 1}
            onClose={onClose}
          />
        ) : (
          <TopActionBar
            title={T.characterExport.title}
            stepLabel={`${T.common.stepIndicator(2, 2)} ${T.common.stepOutput}`}
            leftLabel={T.common.back}
            onLeft={() => setStep(1)}
            rightLabel={runExport.isPending ? T.characterExport.preparing : T.characterExport.exportButton(selected.length)}
            onRight={doExport}
            rightDisabled={runExport.isPending}
            onClose={onClose}
          />
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {step === 1 ? (
            <>
              <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
                {T.characterExport.description}
              </p>
              <SelectedCharacterIcons
                characters={selected
                  .map((id) => characters.find((c) => c.id === id))
                  .filter((c): c is CharacterItem => c != null)}
              />
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelected((prev) => [...new Set([...prev, ...visibleCharacters.map((c) => c.id)])])}
                  className="rounded-full px-3 py-1.5 text-sm font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.characterExport.selectAll}
                </button>
                <button
                  type="button"
                  onClick={() => setSelected([])}
                  className="rounded-full px-3 py-1.5 text-sm font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.characterExport.clearAll}
                </button>
                <span className="text-xs" style={{ color: "var(--dim)" }}>{T.common.selectedCount(selected.length)}</span>
              </div>
              {categories.length > 0 && (
                <div className="mt-3 flex flex-nowrap items-center gap-2">
                  <CategoryFilterSelect id="char-export-category-filter" categories={categories} value={catFilter} onChange={setCatFilter} />
                </div>
              )}
              <CharacterCheckList
                characters={visibleCharacters}
                selected={selected}
                onToggle={toggle}
                ariaLabel={(c) => T.characterExport.selectAria(c.display_name)}
                badge={(c) => (!c.image_url ? <span className="text-xs" style={{ color: "var(--dim)" }}>{T.characterExport.noImageNote}</span> : null)}
              />
            </>
          ) : (
            <>
              <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{T.common.stepCharacters}</p>
              <p className="mt-1 text-sm" style={{ color: "var(--text)" }}>{T.common.selectedCount(selected.length)}</p>
              <SelectedCharacterIcons
                characters={selected
                  .map((id) => characters.find((c) => c.id === id))
                  .filter((c): c is CharacterItem => c != null)}
              />
              <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-2xl px-3 py-2.5" style={{ background: "var(--surface-alt)" }}>
                <input
                  type="checkbox"
                  checked={includeImages}
                  onChange={(e) => setIncludeImages(e.target.checked)}
                  aria-label={T.characterExport.includeImages}
                  className="mt-0.5 h-5 w-5 shrink-0"
                />
                <span>
                  <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.characterExport.includeImages}</span>
                  <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.characterExport.includeImagesDesc}</span>
                </span>
              </label>
              {fallbackJson !== null && (
                <div className="mt-3 rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
                  <p className="text-sm leading-relaxed" style={{ color: "var(--text)" }}>{T.characterExport.exportFallbackNote}</p>
                  <textarea
                    readOnly
                    value={fallbackJson}
                    aria-label={T.characterExport.exportTextAria}
                    rows={10}
                    className="mt-2 w-full rounded-xl p-2 text-xs leading-relaxed"
                    style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                    onFocus={(e) => e.target.select()}
                  />
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void copyFallback()}
                      className="rounded-full px-4 py-2 text-sm font-bold"
                      style={{ background: "var(--accent-bg)", color: "#fff" }}
                    >
                      {T.characterExport.exportCopyButton}
                    </button>
                    <button
                      type="button"
                      onClick={() => { setFallbackJson(null); setCopyMsg(""); }}
                      className="rounded-full px-4 py-2 text-sm font-bold"
                      style={{ background: "var(--surface)", color: "var(--text)" }}
                    >
                      {T.common.close}
                    </button>
                    {copyMsg && <span className="text-sm" style={{ color: "var(--dim)" }}>{copyMsg}</span>}
                  </div>
                </div>
              )}
            </>
          )}
          {error && <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger)" }}>{error}</p>}
        </div>
      </div>
    </div>
  );
}

export function HomeView({ go, initialTab, onTabChange }: { go: (v: View) => void; initialTab?: HomeTab; onTabChange: (t: HomeTab) => void }) {
  const queryClient = useQueryClient();
  // 一覧上部のタブ: 個人（キャラとの1対1）/ グループ / 小説。
  // 再読み込み後の復元で渡されたタブ（initialTab）を優先する。
  const [homeTab, setHomeTab] = useState<HomeTab>(initialTab ?? sessionHomeTab);
  // 前回表示した個人一覧の控えが、今の表示条件（ページ・
  // お気に入りのみ・並び替え）と合えば、それを初期表示にする。
  // 合わなければ従来通り読み込み表示から始める。控えを出した
  // 場合は、裏で表示ページ分を取り直して差し替えるまで
  // 「読み込み中」を重ねる（charRefreshing）。
  const [initialChunk] = useState<{ params: ChunkParams; load: ChunkLoad | null }>(() => {
    const snap = readListSnapshot<PersonalSnapshot>(PERSONAL_SNAPSHOT_KEY, isPersonalSnapshot);
    const params: ChunkParams = {
      search: "",
      categoryFilter: "all",
      // 再起動直後（セッション内未設定）は控えの条件を引き継ぎ、
      // 前回と同じページ・絞り込みで即表示する。
      favoritesOnly: sessionCharFavoritesOnly ?? snap?.favoritesOnly ?? false,
      sort: sessionSort ?? undefined,
      page: sessionCharPage ?? snap?.page ?? 0,
    };
    const usable =
      snap &&
      snap.favoritesOnly === params.favoritesOnly &&
      snap.page === params.page &&
      (sessionSort === null || sessionSort === snap.sort) &&
      // キャラが居ない状態の控えは出さない（空状態の表示は
      // 全件取得側の画面が担うため、従来の読み込みから始める）。
      (snap.items.length > 0 || (snap.total === 0 && snap.totalCharacters > 0))
        ? snap
        : null;
    return {
      params,
      load: usable
        ? {
            params,
            items: usable.items,
            total: usable.total,
            totalCharacters: usable.totalCharacters,
            categories: usable.categories,
            prefs: { sort: usable.sort },
            done: true,
            failed: false,
          }
        : null,
    };
  });
  const [chunkParams, setChunkParams] = useState<ChunkParams>(initialChunk.params);
  const [chunkLoad, setChunkLoad] = useState<ChunkLoad | null>(initialChunk.load);
  // 前回の一覧の上に重ねる「読み込み中」表示。控えで開いた時と、
  // タブへ戻った時・条件を変えた時の再取得で出す。定期更新と
  // 承認・削除などの無効化による再取得では出さない（静かに差し替える）。
  const [charRefreshing, setCharRefreshing] = useState(initialChunk.load !== null);
  // グループ一覧も同じく、前回表示したページの控えで開く。
  const [initialGroupChunk] = useState<GroupSnapshot | null>(() => {
    const snap = readListSnapshot<GroupSnapshot>(GROUP_SNAPSHOT_KEY, isGroupSnapshot);
    return snap &&
      (sessionGroupPage === null || snap.page === sessionGroupPage) &&
      (sessionGroupFavoritesOnly === null || snap.favoritesOnly === sessionGroupFavoritesOnly)
      ? snap
      : null;
  });
  const [groupRefreshing, setGroupRefreshing] = useState(initialGroupChunk !== null);
  // 控え表示後の再取得がまだ終わっていない印。タブを離れて
  // 中断されても、戻った時に再取得をやり直すために残す。
  const snapshotRefreshPendingRef = useRef(initialChunk.load !== null);
  // 次の個人一覧の再取得を静かに行う印（定期更新・無効化経由）。
  const silentCharRefreshRef = useRef(false);
  const chunkLoadRef = useRef<ChunkLoad | null>(null);
  chunkLoadRef.current = chunkLoad;
  const groupChunkRef = useRef<GroupSnapshot | null>(null);
  const changeHomeTab = (t: HomeTab) => {
    sessionHomeTab = t;
    // 個人タブへ戻った時は、前回の一覧を見せたまま裏で取り直す。
    // 初回（控えの再取得が控えている場合）はその取得に任せる。
    if (
      t === "personal" &&
      homeTab !== "personal" &&
      chunkLoadRef.current?.done &&
      !snapshotRefreshPendingRef.current
    ) {
      setCharRefreshing(true);
      setChunkParams((prev) => ({ ...prev }));
    }
    // グループタブへ戻った時の再取得は取得側の effect が行い、
    // ここでは「読み込み中」の重ね表示だけを先に出す。
    if (t === "group" && homeTab !== "group" && groupChunkRef.current) {
      setGroupRefreshing(true);
    }
    setHomeTab(t);
    onTabChange(t);
  };
  // 起動直後にサーバ側の控えからタブが復元された場合は追随する
  // （利用者のタップでは initialTab と同じ値になるため何もしない）。
  useEffect(() => {
    if (initialTab && initialTab !== homeTab) {
      sessionHomeTab = initialTab;
      setHomeTab(initialTab);
    }
  }, [initialTab, homeTab]);
  // カテゴリ絞り込み: "all" = 全て表示 / "none" = 未分類のみ / 数値 = そのカテゴリのみ。
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  // キャラ名検索: 入力がある間だけ、名前に入力文字列を含むキャラに絞る。
  // カテゴリ絞り込み・並び替えと併用する（displayedCharacters の算出で重ねる）。
  const [searchQuery, setSearchQuery] = useState("");
  // 並び替えの初期値は、セッション内の選択→控えの実効値→既定の順。
  // 取得条件の sort はセッション内に選択が無ければ undefined のままにし、
  // 保存済みの表示設定をサーバ側で使わせる（控えの並びと食い違えば
  // 再取得の差し替えで直る）。
  const [sort, setSort] = useState<CharSort>(
    () => sessionSort ?? initialChunk.load?.prefs?.sort ?? "newest",
  );
  // 全件は書き出しと分割取得の失敗時に限る。
  const [fullHomeWanted, setFullHomeWanted] = useState(false);
  const [scheduleSheet, setScheduleSheet] = useState<{ mode: "create" } | { mode: "edit"; schedule: ScheduleItem } | null>(null);
  const home = useQuery({
    queryKey: ["home"],
    queryFn: () => api.listHome({ device_key: deviceKey() }),
    // 小説タブ表示中はキャラ・グループ一覧の定期再取得を止める:
    // 表示していない一覧の取得が小説一覧・表紙の
    // 読み込みと競合するため。タブを戻せば再開する。
    // 音声生成中は、タグと伏せたプレビューの解除を遅らせないよう短くする。
    refetchInterval: (q) => {
      if (homeTab === "novel") return false;
      const data = q.state.data;
      const generating =
        data?.characters.some((c) => c.voice_generating || c.last_message_preview_hidden) ||
        data?.groups.some((g) => g.voice_generating || g.last_message_preview_hidden);
      return generating ? 3000 : 20000;
    },
    // タブ切り替えのたびに取り直さない。直前に取得済みならそのまま使い、
    // 15秒経ってから裏で取り直す（一覧へ戻る時は goHome が明示的に
    // 無効化するため、そちらの最新化は従来通り）。
    staleTime: 15000,
    refetchOnWindowFocus: false,
    // 書き出しやエラー復旧、未取得状態での定期送信カテゴリ選択時に全件取得を使う。
    enabled: fullHomeWanted || (scheduleSheet !== null && !chunkLoad),
  });
  const homeLoaded = fullHomeWanted && home.data != null;
  // 一覧表示直後に表紙30件分の画像デコードが走り、表示消失の
  // 引き金になり得るため。小説タブを開いた時に通常取得する。
  const [showOtherMenu, setShowOtherMenu] = useState(false);
  const [showGroupOtherMenu, setShowGroupOtherMenu] = useState(false);
  const [showCharExport, setShowCharExport] = useState(false);
  const [confirmDeleteChar, setConfirmDeleteChar] = useState<CharacterItem | null>(null);
  const [menuGroup, setMenuGroup] = useState<{ group: GroupItem; anchor: PopoverAnchor } | null>(null);
  const [confirmDeleteGroup, setConfirmDeleteGroup] = useState<GroupItem | null>(null);
  const [deleteGroupError, setDeleteGroupError] = useState("");
  const [imageEditChar, setImageEditChar] = useState<CharacterItem | null>(null);
  const [menuChar, setMenuChar] = useState<{ character: CharacterItem; anchor: PopoverAnchor; anchorId: string } | null>(null);
  const [editSettingsChar, setEditSettingsChar] = useState<CharacterItem | null>(null);
  const [renameChar, setRenameChar] = useState<CharacterItem | null>(null);
  const [voiceChar, setVoiceChar] = useState<CharacterItem | null>(null);
  const [categoryAssignChar, setCategoryAssignChar] = useState<CharacterItem | null>(null);
  const [showCategoryManage, setShowCategoryManage] = useState(false);
  const [showThemeColor, setShowThemeColor] = useState(false);
  const [showGlobalSettings, setShowGlobalSettings] = useState(false);
  // 全体設定ウィンドウ内のページ: 音声読み上げは
  // 別ページにし、「音声設定」ボタンで切り替える。開くたびに全体設定の
  // ページから始める。ページを切り替えたらシートのスクロールを先頭へ戻す。
  const [globalSettingsPage, setGlobalSettingsPage] = useState<"main" | "voice">("main");
  const globalSettingsScrollRef = useRef<HTMLDivElement | null>(null);
  const globalSettingsBackdrop = useBackdropClose(() => setShowGlobalSettings(false));
  useEffect(() => {
    globalSettingsScrollRef.current?.scrollTo({ top: 0 });
  }, [globalSettingsPage, showGlobalSettings]);
  // グループ一覧のページ。
  const [groupPage, setGroupPage] = useState(initialGroupChunk?.page ?? sessionGroupPage ?? 0);
  const changeGroupPage = (p: number) => {
    sessionGroupPage = p;
    setGroupPage(p);
  };
  // 「お気に入りのみ表示」トグル。切り替えたら先頭ページへ戻す。
  const [groupFavoritesOnly, setGroupFavoritesOnly] = useState(
    initialGroupChunk?.favoritesOnly ?? sessionGroupFavoritesOnly ?? false,
  );
  const changeGroupFavoritesOnly = (v: boolean) => {
    sessionGroupFavoritesOnly = v;
    setGroupFavoritesOnly(v);
    changeGroupPage(0);
  };
  // 個人一覧の「お気に入りのみ表示」トグル。切り替えたら先頭ページへ戻し、
  // 逐次取得中は新しい条件で取り直す（restartChunkLoad は定義位置の都合で
  // ここでは呼べないため、切り替え処理は下の changeCharFavoritesOnly）。
  const [charFavoritesOnly, setCharFavoritesOnly] = useState(initialChunk.params.favoritesOnly);
  // 個人一覧のページ（50人/ページ）。検索・カテゴリ絞り込み・並び替えを
  // 変えた時は先頭ページへ戻す（resetCharPage）。
  const [charPage, setCharPage] = useState(initialChunk.params.page);
  const resetCharPage = () => {
    sessionCharPage = 0;
    setCharPage(0);
  };
  // カテゴリ順の区画の折りたたみ。見出しを押すたびに開閉する。
  // 名前検索中は、閉じた区画の中の一致が見えなくならないよう
  // 全区画を展開して表示する（閉じた状態自体は保持し、検索を
  // 消せば元に戻る）。
  const [collapsedCategorySections, setCollapsedCategorySections] = useState(
    sessionCollapsedCategorySections,
  );
  const isCategorySectionCollapsed = (sectionId: number | null) =>
    searchQuery.trim() === "" &&
    collapsedCategorySections.has(String(sectionId ?? "none"));
  const toggleCategorySection = (sectionId: number | null) => {
    const key = String(sectionId ?? "none");
    const next = new Set(collapsedCategorySections);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    sessionCollapsedCategorySections = next;
    setCollapsedCategorySections(next);
  };
  // 逐次取得の実行: 個人タブで全件データがまだ無い間、条件（chunkParams）の
  // 表示中ページの先頭から単位ごとに取得して追加表示する（50人/ページの
  // ページ分けは検索・絞り込み・並び替え適用後の列に対して行う）。
  // タブを離れたら中断し、戻ったら届いた分から再開する。条件が変わったら
  // そのページの先頭から取り直す。
  // 前回と同じ条件の取り直し（一覧へ戻った時・タブへ戻った時・定期更新）は、
  // 前回の一覧を見せたまま表示ページ分をまとめて取り、届いた時点で
  // 一度に差し替える（途中で人数が減って増える見え方をしない）。
  // 戻った時の取り直しでは「読み込み中」を重ね、定期更新と
  // 無効化経由では静かに差し替える。
  useEffect(() => {
    if (homeLoaded || homeTab !== "personal") return;
    const prev = chunkLoadRef.current;
    const sameParamsObject = prev !== null && prev.params === chunkParams;
    // 表示し終えたページがあり、控えの再取得も控えていなければ何もしない。
    if (sameParamsObject && (prev.done || prev.failed) && !snapshotRefreshPendingRef.current) {
      return;
    }
    // 表示中の条件と新しい条件が同じかどうか。sort が未指定の時は
    // 保存済みの表示設定（表示中の実効値と同じとみなす）を使う。
    const prevSort = prev?.prefs?.sort ?? prev?.params.sort;
    const sameConditions =
      prev !== null &&
      prev.params.search === chunkParams.search &&
      prev.params.categoryFilter === chunkParams.categoryFilter &&
      prev.params.favoritesOnly === chunkParams.favoritesOnly &&
      prev.params.page === chunkParams.page &&
      (chunkParams.sort === undefined || prevSort === undefined || chunkParams.sort === prevSort);
    // 同じ条件の取り直しは、前回表示を残したまままとめて差し替える。
    const atomicRefresh = sameConditions && prev !== null && (prev.items.length > 0 || prev.total !== null);
    const resumable =
      !atomicRefresh && sameParamsObject && prev && !prev.done && !prev.failed ? prev : null;
    const silent = silentCharRefreshRef.current;
    silentCharRefreshRef.current = false;
    if (prev && (prev.items.length > 0 || prev.total !== null)) {
      // 前回の一覧が見えている間の取り直し。静かな更新以外は
      // 「読み込み中」を重ねる（控えで開いた直後は初期値でも出ている）。
      // 静かな更新が重なっても、出ている重ね表示は消さない。
      setCharRefreshing((cur) => cur || !silent);
    }
    let cancelled = false;
    void (async () => {
      const chunkItemKey = (c: CharacterItem) => `${c.category_section_id ?? "none"}:${c.id}`;
      let items: CharacterItem[] = resumable ? [...resumable.items] : [];
      let fetchedCount = items.length;
      let total: number | null = resumable?.total ?? null;
      // 2単位目以降は、最初の応答で分かった実効の並び替えを明示して
      // 条件を固定する（途中で保存設定が変わっても順番を崩さない）。
      // 同じ条件の取り直しでは実効値を固定せず、保存済みの表示設定や
      // 選択中の並び替えで取り直して最新へ合わせる。
      let effectiveSort = resumable?.prefs?.sort ?? chunkParams.sort;
      // このページで取る人数（総数が分かるまでは未定）。
      const pageStart = chunkParams.page * CHAR_PAGE_SIZE;
      const pageTarget = () =>
        total === null ? null : Math.max(0, Math.min(CHAR_PAGE_SIZE, total - pageStart));
      try {
        while (!cancelled && (total === null || fetchedCount < (pageTarget() ?? 0))) {
          const target = pageTarget();
          const limit = Math.min(
            // まとめて差し替える取り直しは表示ページ分を一度に取る。
            // 初回・条件変更時は8人→残り42人の順に届いた分から出す。
            atomicRefresh ? CHAR_PAGE_SIZE : fetchedCount === 0 ? CHAR_CHUNK_FIRST : CHAR_CHUNK_STEP,
            target === null ? CHAR_PAGE_SIZE : target - fetchedCount,
          );
          const res = await api.listHomeCharacters({
            device_key: deviceKey(),
            offset: pageStart + fetchedCount,
            limit,
            sort: effectiveSort,
            search: chunkParams.search,
            category_filter: chunkParams.categoryFilter,
            favorites_only: chunkParams.favoritesOnly,
          });
          if (cancelled) return;
          effectiveSort = res.char_sort;
          total = res.total;
          // 保持していたページが総数の範囲外（キャラが減った等）なら、
          // 最終ページへ寄せて取り直す。「読み込み中」は寄せた先の
          // 取得が届くまで出したままにする。
          if (total > 0 && pageStart >= total) {
            const lastPage = Math.ceil(total / CHAR_PAGE_SIZE) - 1;
            sessionCharPage = lastPage;
            setCharPage(lastPage);
            snapshotRefreshPendingRef.current = false;
            setChunkParams((prev) => ({ ...prev, page: lastPage }));
            return;
          }
          const seen = new Set(items.map(chunkItemKey));
          const added = res.characters.filter((c) => !seen.has(chunkItemKey(c)));
          items = [...items, ...added];
          fetchedCount += res.characters.length;
          const done = fetchedCount >= (pageTarget() ?? 0);
          // まとめて差し替える取り直しでは、ページ分がそろうまで
          // 前回表示のままにする。
          if (!atomicRefresh || done) {
            setChunkLoad({
              params: chunkParams,
              items,
              total,
              totalCharacters: res.total_characters,
              categories: res.categories,
              prefs: { sort: res.char_sort },
              done,
              failed: false,
            });
            // 新しい一覧が出た時点で「読み込み中」の重ね表示を消す
            // （条件変更時の段階表示では最初の単位で消える）。
            setCharRefreshing(false);
          }
          if (done) {
            snapshotRefreshPendingRef.current = false;
            return;
          }
          if (res.characters.length === 0 || added.length === 0) break;
        }
        // 総数に届かないまま空の単位が返った場合も、全件取得へ切り替える。
        if (!cancelled) {
          snapshotRefreshPendingRef.current = false;
          setCharRefreshing(false);
          setFullHomeWanted(true);
        }
      } catch {
        if (cancelled) return;
        snapshotRefreshPendingRef.current = false;
        setCharRefreshing(false);
        // 逐次取得に失敗したら、全件取得に任せる。前回の一覧が
        // 出ている場合はそのまま残し、全件取得の結果で差し替える。
        setChunkLoad((cur) =>
          cur && (cur.params === chunkParams || atomicRefresh)
            ? { ...cur, failed: true }
            : {
                params: chunkParams,
                items,
                total,
                totalCharacters: null,
                categories: [],
                prefs: null,
                done: false,
                failed: true,
              },
        );
        setFullHomeWanted(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chunkParams, homeTab, homeLoaded]);
  // 表示し終えた個人一覧を、次回戻った時の初期表示用に控える。
  // 戻った時に復元される条件（検索なし・カテゴリ絞り込みなし）の
  // 時だけ控え、検索・絞り込み中の表示では上書きしない。
  useEffect(() => {
    if (chunkLoad === initialChunk.load || !chunkLoad?.done || chunkLoad.failed) return;
    if (chunkLoad.params.search !== "" || chunkLoad.params.categoryFilter !== "all") return;
    const effectiveSort = chunkLoad.prefs?.sort ?? chunkLoad.params.sort;
    if (!effectiveSort || chunkLoad.total === null || chunkLoad.totalCharacters === null) return;
    writeListSnapshot(PERSONAL_SNAPSHOT_KEY, {
      favoritesOnly: chunkLoad.params.favoritesOnly,
      sort: effectiveSort,
      page: chunkLoad.params.page,
      items: chunkLoad.items,
      total: chunkLoad.total,
      totalCharacters: chunkLoad.totalCharacters,
      categories: chunkLoad.categories,
    } satisfies PersonalSnapshot);
  }, [chunkLoad, initialChunk.load]);
  // キャラが居ない場合は空状態の画面（全件取得側）へ切り替える。
  // 逐次表示のままでは「読み込み中」から進まないため。
  useEffect(() => {
    if (chunkLoad?.done && chunkLoad.totalCharacters === 0 && !fullHomeWanted) {
      setFullHomeWanted(true);
    }
  }, [chunkLoad, fullHomeWanted]);
  // 逐次取得中に検索・絞り込み・並び替え・ページが変わったら、新しい条件で
  // そのページの先頭から取り直す。全件データがある時は画面側の
  // 絞り込み・並び替え・ページ分けだけで即座に反映できるため何もしない。
  // 逐次取得が終わった後でも全件データがまだ無ければ取り直す
  // （ページ送りで次のページを段階表示するため）。
  const restartChunkLoad = (patch: Partial<ChunkParams>) => {
    if (homeLoaded) return;
    setChunkParams((prev) => ({ ...prev, ...patch }));
  };
  // 個人一覧のページ送り。1ページが長いため、移動したら先頭へ戻す。
  const changeCharPage = (p: number) => {
    sessionCharPage = p;
    setCharPage(p);
    restartChunkLoad({ page: p });
    scrollToPageTop();
  };
  // グループタブの逐次表示: 全件取得（listHome）が届く前に、
  // 表示中ページ分（10件）だけを listHomeGroups で取得して先に表示する。
  // ページ送り・お気に入りのみ表示の切り替えでも同じ取得を使い、
  // 届くまでは前のページの表示を残す。失敗したら全件取得に任せる。
  // 一覧へ戻った時は前回表示したページの控えを即表示し、裏で
  // 取り直して差し替えるまでの間「読み込み中」を重ねる。
  // 定期更新と無効化経由の取り直し（groupChunkSeq の増加）では
  // 重ね表示を出さず静かに差し替える。
  const [groupChunk, setGroupChunk] = useState<GroupSnapshot | null>(initialGroupChunk);
  groupChunkRef.current = groupChunk;
  const [groupChunkFailed, setGroupChunkFailed] = useState(false);
  const [groupChunkSeq, setGroupChunkSeq] = useState(0);
  const lastGroupFetchRef = useRef<{ page: number; favoritesOnly: boolean; seq: number } | null>(null);
  useEffect(() => {
    if (homeLoaded || homeTab !== "group") return;
    const last = lastGroupFetchRef.current;
    // ページ・絞り込みが同じで seq だけが進んだ場合は、定期更新か
    // 無効化経由の静かな取り直し。それ以外（戻った時・タブへ
    // 戻った時・ページ送り・絞り込み切り替え）は重ね表示を出す。
    const silent =
      last !== null &&
      last.page === groupPage &&
      last.favoritesOnly === groupFavoritesOnly &&
      last.seq !== groupChunkSeq;
    lastGroupFetchRef.current = { page: groupPage, favoritesOnly: groupFavoritesOnly, seq: groupChunkSeq };
    if (groupChunkRef.current) setGroupRefreshing((cur) => cur || !silent);
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.listHomeGroups({
          device_key: deviceKey(),
          offset: groupPage * GROUP_PAGE_SIZE,
          limit: GROUP_PAGE_SIZE,
          favorites_only: groupFavoritesOnly,
        });
        if (cancelled) return;
        // 保持していたページが総数の範囲外（グループが減った等）なら、
        // 最終ページへ寄せて取り直す。「読み込み中」は寄せた先の
        // 取得が届くまで出したままにする。
        if (res.total > 0 && groupPage * GROUP_PAGE_SIZE >= res.total) {
          changeGroupPage(Math.ceil(res.total / GROUP_PAGE_SIZE) - 1);
          return;
        }
        setGroupChunkFailed(false);
        setGroupRefreshing(false);
        setGroupChunk({
          page: groupPage,
          favoritesOnly: groupFavoritesOnly,
          items: res.groups,
          total: res.total,
          totalCharacters: res.total_characters,
        });
      } catch {
        if (!cancelled) {
          setGroupChunkFailed(true);
          setGroupRefreshing(false);
          setFullHomeWanted(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // changeGroupPage はセッション内ストアと state の更新だけ。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homeLoaded, homeTab, groupPage, groupFavoritesOnly, groupChunkSeq]);
  // 表示中のグループ一覧を、次回戻った時の初期表示用に控える。
  useEffect(() => {
    if (groupChunk) writeListSnapshot(GROUP_SNAPSHOT_KEY, groupChunk);
  }, [groupChunk]);
  // 承認・削除などによる ["home"] の無効化と定期更新を表示ページだけで受ける。
  // これらは静かな差し替えにし、「読み込み中」の重ね表示は出さない。
  // 一覧へ戻る時の goHome の無効化でマウント直後に走る分は、
  // 控え表示後の再取得と二重になるため1回だけ読み捨てる
  // （戻った時の最新化は控えの再取得が担う）。
  const [visibleMountSwallow] = useState(
    () =>
      new Set<HomeTab>(
        (["personal", "group"] as const).filter(
          (t) => queryClient.getQueryState(["home", "visible", t])?.isInvalidated,
        ),
      ),
  );
  const currentRows = homeTab === "personal" ? chunkLoad?.items : groupChunk?.items;
  const quickRefresh = currentRows?.some(row => row.voice_generating || row.last_message_preview_hidden);
  useQuery({
    queryKey: ["home", "visible", homeTab],
    enabled: !fullHomeWanted && homeTab !== "novel",
    initialData: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchInterval: homeTab === "personal" && chunkLoad?.params !== chunkParams ? false : quickRefresh ? 3000 : 20000,
    queryFn: () => {
      if (visibleMountSwallow.has(homeTab)) {
        visibleMountSwallow.delete(homeTab);
        return Date.now();
      }
      if (homeTab === "personal") {
        silentCharRefreshRef.current = true;
        setChunkParams(prev => ({ ...prev }));
      } else setGroupChunkSeq(seq => seq + 1);
      return Date.now();
    },
  });
  // スケジューリング: 一覧と編集シート。前回の一覧の控えで即表示し、
  // 裏で取り直して差し替える。
  const schedulesQuery = useQuery({
    queryKey: ["schedules"],
    queryFn: () => api.listSchedules({}),
    refetchInterval: 30000,
    refetchOnWindowFocus: false,
    enabled: homeTab === "group",
    ...listSnapshotInitialData<SchedulesData>(
      "schedules",
      (v) => !!v && typeof v === "object" && Array.isArray((v as SchedulesData).schedules),
    ),
  });
  usePersistListSnapshot("schedules", schedulesQuery.data);
  // 全体設定: 返信が届いたらClaudeへ通知する ON/OFF。サーバ側（meta）に保存する。
  // 返信を考えるAI: reply_engine（antigravity / claude / muse / copilot / codex / gemini）と、
  // エンジンごとのモデル antigravity_model / claude_model / codex_model /
  // gemini_model / copilot_model も同じ全体設定に
  // 含まれる。保存は変更した項目だけを送る（saveSettings）。
  // 一覧の初回描画を遅延させないよう、設定画面やその他メニューを開くまで取得を遅延させる。
  const globalSettingsNeeded =
    showGlobalSettings || showOtherMenu || showGroupOtherMenu || showThemeColor;
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
    enabled: globalSettingsNeeded,
  });
  const saveGlobalSettings = useMutation({
    mutationFn: async (
      v: Partial<Omit<GlobalSettings, "engine_status">> & { device_key: string },
    ) => await api.saveGlobalSettings(v),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["global-settings"] });
      queryClient.invalidateQueries({ queryKey: ["global-settings-theme"] });
    },
  });
  const settingsNotify = globalSettings.data?.notify_reply ?? false;
  // エラー通知は既定 ON（未取得の間も ON として表示する）。
  const settingsNotifyError = globalSettings.data?.notify_error ?? true;
  const settingsEngine = globalSettings.data?.reply_engine ?? "muse";
  const settingsModel = globalSettings.data?.claude_model ?? "sonnet";
  const settingsCopilotModel = globalSettings.data?.copilot_model ?? "auto";
  const settingsCodexModel = globalSettings.data?.codex_model ?? "auto";
  const settingsGeminiModel = globalSettings.data?.gemini_model ?? "auto";
  const settingsAntigravityModel = globalSettings.data?.antigravity_model ?? "auto";
  const settingsTheme = globalSettings.data?.theme_color ?? "default";
  // 自動削除（既定 OFF・保持期間90日）は、未取得の間も既定値で表示する。
  const settingsAutoDelete = globalSettings.data?.group_auto_delete_enabled ?? false;
  const settingsRetentionDays = globalSettings.data?.group_retention_days ?? 90;
  const settingsPolish = globalSettings.data?.polish_after_generation ?? false;
  // アバター管理ツール（連携先）が設定されていない環境では一括
  // 取り込み等を選択できない形で出し、全体設定に連携先設定の
  // 依頼文を表示する。未取得の間は有る側に
  // 倒し、取得後にグレーアウトへ切り替わるちらつきを避ける。
  const settingsAvatarToolAvailable = globalSettings.data?.avatar_tool_available ?? true;
  // 変更した項目だけを送る。キャッシュ値を
  // 全項目送ると、別端末で変えたエンジン・モデル・通知・自動削除等を
  // 古い値で上書きしてしまうため。省略した項目はサーバ側で現在の値を維持する。
  // テーマカラーも同様に、テーマ自体を変更した時だけ送る。
  const saveSettings = (patch: Partial<Omit<GlobalSettings, "engine_status">>) =>
    saveGlobalSettings.mutate({
      ...patch,
      device_key: deviceKey(),
    });
  // テーマカラーは選んだ瞬間に全体へ反映する（App が global-settings-theme を見て
  // data-theme-color を切り替える）。保存に失敗したら再取得で戻る。
  const changeThemeColor = (v: GlobalSettings["theme_color"]) => {
    queryClient.setQueryData<GlobalSettings>(["global-settings"], (old) =>
      old ? { ...old, theme_color: v } : old,
    );
    queryClient.setQueryData<GlobalSettings>(["global-settings-theme"], (old) =>
      old ? { ...old, theme_color: v } : old,
    );
    saveSettings({ theme_color: v });
  };
  // 返信を考えるAIも選んだ瞬間に反映する。未設定警告は選択中のAIに
  // ついてだけ出すため、保存・再取得を待たずに警告の対象を切り替える。
  // 保存に失敗したら再取得で戻る。
  const changeReplyEngine = (v: GlobalSettings["reply_engine"]) => {
    queryClient.setQueryData<GlobalSettings>(["global-settings"], (old) =>
      old ? { ...old, reply_engine: v } : old,
    );
    saveSettings({ reply_engine: v });
  };

  // 並び替えの選択はサーバ側（meta）に保存し、次回開いた時に復元する
  // （表示形式は一覧表示のみ）。
  // （永続化の正はサーバ値）。
  // 利用者がこの画面で変更した後は、サーバ値で上書きしない（prefsTouchedRef）。
  // 変更時はセッション内ストアと一覧キャッシュにも即時反映し、チャット画面へ
  // 遷移して戻った時も手動更新なしで選択中の並び順で表示されるようにする。
  const prefsTouchedRef = useRef(sessionSort !== null);
  const savePrefs = useMutation({
    mutationFn: async (p: { char_sort: CharSort }) => await api.saveListPrefs(p),
  });
  // 表示設定のサーバ値は、全件取得より先に逐次取得の最初の単位でも届く。
  // ただし localStorage 控え（initialChunk.load）の値でセッション内の
  // 並び替えを固定してしまわないよう、サーバ応答のみを反映する。
  const serverSort = homeLoaded
    ? home.data?.char_sort
    : chunkLoad !== initialChunk.load
      ? chunkLoad?.prefs?.sort
      : undefined;
  // サーバ保存の並び替えは描画前に反映する（useLayoutEffect）。
  // 描画後だと、初期値の並びで一瞬出てから並び替わるチカつきになる。
  useLayoutEffect(() => {
    if (prefsTouchedRef.current || serverSort === undefined) return;
    sessionSort = serverSort;
    setSort(serverSort);
  }, [serverSort]);

  const changeSort = (v: CharSort) => {
    prefsTouchedRef.current = true;
    sessionSort = v;
    setSort(v);
    // 一覧キャッシュにも即時反映する（戻ってきた時に古い値で上書きされないように）。
    queryClient.setQueryData<Home>(["home"], (old) => (old ? { ...old, char_sort: v } : old));
    resetCharPage();
    restartChunkLoad({ sort: v, page: 0 });
    savePrefs.mutate({ char_sort: v });
  };

  // 検索・カテゴリ絞り込みの変更。逐次取得中は新しい条件で取り直す
  // （検索は入力のたびに取り直さないよう少し待つ）。
  const searchRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changeSearchQuery = (v: string) => {
    setSearchQuery(v);
    resetCharPage();
    if (searchRestartTimerRef.current) clearTimeout(searchRestartTimerRef.current);
    searchRestartTimerRef.current = setTimeout(() => restartChunkLoad({ search: v, page: 0 }), 300);
  };
  const changeCategoryFilter = (v: CategoryFilter) => {
    setCategoryFilter(v);
    resetCharPage();
    restartChunkLoad({ categoryFilter: v, page: 0 });
  };
  const changeCharFavoritesOnly = (v: boolean) => {
    sessionCharFavoritesOnly = v;
    setCharFavoritesOnly(v);
    resetCharPage();
    restartChunkLoad({ favoritesOnly: v, page: 0 });
  };
  // キャラ情報の出力は全キャラが対象のため、逐次表示中（全件取得前）に
  // 開こうとしたら全件取得を始めて、届いてから開く。
  const [pendingCharExport, setPendingCharExport] = useState(false);
  const openCharExport = () => {
    if (homeLoaded) {
      setShowCharExport(true);
    } else {
      setPendingCharExport(true);
      setFullHomeWanted(true);
    }
  };
  useEffect(() => {
    if (homeLoaded && pendingCharExport) {
      setPendingCharExport(false);
      setShowCharExport(true);
    } else if (pendingCharExport && home.isError) {
      setPendingCharExport(false);
    }
  }, [homeLoaded, pendingCharExport, home.isError]);

  // 会話を開く時は、一覧キャッシュの未読をその場で0にしてから遷移する。
  // サーバ側の既読化は会話画面の状態取得でも行われるが、一覧へ戻った時に
  // キャッシュの古い未読件数が残ってバッジが消えない事象への対策として、
  // 遷移時点で楽観的に消し、裏で再取得してサーバ値と一致させる。
  const openView = (v: View) => {
    if (v.kind === "chat") {
      queryClient.setQueryData<Home>(["home"], (old) =>
        old ? { ...old, characters: old.characters.map((c) => (c.id === v.characterId ? { ...c, unread_count: 0 } : c)) } : old,
      );
      // 表示中ページと控えの未読も消す（戻った時に控えの古い
      // バッジが一瞬出ないように。遷移で画面が消える前に
      // 控えへ直接書く）。
      setChunkLoad((cur) =>
        cur
          ? { ...cur, items: cur.items.map((c) => (c.id === v.characterId ? { ...c, unread_count: 0 } : c)) }
          : cur,
      );
      const curChunk = chunkLoadRef.current;
      const curSort = curChunk?.prefs?.sort ?? curChunk?.params.sort;
      if (
        curChunk?.done &&
        !curChunk.failed &&
        curChunk.params.search === "" &&
        curChunk.params.categoryFilter === "all" &&
        curSort &&
        curChunk.total !== null &&
        curChunk.totalCharacters !== null
      ) {
        writeListSnapshot(PERSONAL_SNAPSHOT_KEY, {
          favoritesOnly: curChunk.params.favoritesOnly,
          sort: curSort,
          page: curChunk.params.page,
          items: curChunk.items.map((c) => (c.id === v.characterId ? { ...c, unread_count: 0 } : c)),
          total: curChunk.total,
          totalCharacters: curChunk.totalCharacters,
          categories: curChunk.categories,
        } satisfies PersonalSnapshot);
      }
    } else if (v.kind === "group") {
      queryClient.setQueryData<Home>(["home"], (old) =>
        old ? { ...old, groups: old.groups.map((g) => (g.id === v.groupId ? { ...g, unread_count: 0 } : g)) } : old,
      );
      setGroupChunk((cur) =>
        cur
          ? { ...cur, items: cur.items.map((g) => (g.id === v.groupId ? { ...g, unread_count: 0 } : g)) }
          : cur,
      );
      const curGroup = groupChunkRef.current;
      if (curGroup) {
        writeListSnapshot(GROUP_SNAPSHOT_KEY, {
          ...curGroup,
          items: curGroup.items.map((g) => (g.id === v.groupId ? { ...g, unread_count: 0 } : g)),
        });
      }
    }
    go(v);
  };

  const deleteChar = useMutation({
    mutationFn: async (id: number) => await api.deleteCharacter({ character_id: id }),
    onSuccess: (_, id) => {
      clearHomeSnapshots();
      setChunkLoad((cur) =>
        cur
          ? {
              ...cur,
              items: cur.items.filter((c) => c.id !== id),
              total: cur.total !== null ? Math.max(0, cur.total - 1) : null,
              totalCharacters: cur.totalCharacters !== null ? Math.max(0, cur.totalCharacters - 1) : null,
            }
          : cur,
      );
      setConfirmDeleteChar(null);
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  // グループ一覧からの削除。
  // 実処理は既存の deleteGroup を使う。生成中などサーバ側の制約で削除できない
  // 場合は、そのエラーを確認ダイアログの下ではなく一覧付近に表示して分かるようにする。
  const deleteGroupFromList = useMutation({
    mutationFn: async (id: number) => await api.deleteGroup({ group_id: id }),
    onSuccess: (_, id) => {
      clearHomeSnapshots();
      setGroupChunk((cur) =>
        cur
          ? {
              ...cur,
              items: cur.items.filter((g) => g.id !== id),
              total: Math.max(0, cur.total - 1),
            }
          : cur,
      );
      setConfirmDeleteGroup(null);
      setMenuGroup(null);
      setDeleteGroupError("");
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["schedules"] });
    },
    onError: (e) => {
      setConfirmDeleteGroup(null);
      setDeleteGroupError(errMsg(e, T.home.groupDeleteFailed));
    },
  });
  // お気に入りの登録／解除: 一覧セルの「⋯」から切り替える
  // （チャット内と同じ setFavorite）。★・並び順・「お気に入りのみ」
  // 絞り込みへ即反映するため、全件キャッシュと逐次表示分の両方を
  // 先に書き換え（楽観更新）、失敗したら元へ戻して知らせる。
  // 成功後は全件を取り直して並び順を確定し、逐次表示中はその条件で
  // 取り直す（解除で空いた分へ次の項目が繰り上がる）。
  const [favoriteError, setFavoriteError] = useState("");
  const favoriteToggle = useMutation({
    mutationFn: async (v: { kind: "chat" | "group"; id: number; isFavorite: boolean }) =>
      await api.setFavorite({ target_kind: v.kind, target_id: v.id, is_favorite: v.isFavorite }),
    onMutate: (v) => {
      setFavoriteError("");
      const prevHome = queryClient.getQueryData<Home>(["home"]);
      const prevChunk = chunkLoadRef.current;
      const prevGroupChunk = groupChunk;
      queryClient.setQueryData<Home>(["home"], (old) =>
        old
          ? v.kind === "chat"
            ? { ...old, characters: old.characters.map((c) => (c.id === v.id ? { ...c, is_favorite: v.isFavorite } : c)) }
            : { ...old, groups: old.groups.map((g) => (g.id === v.id ? { ...g, is_favorite: v.isFavorite } : g)) }
          : old,
      );
      if (v.kind === "chat") {
        setChunkLoad((cur) => {
          if (!cur) return cur;
          // 「お気に入りのみ」表示中の解除は、その場で一覧から外す
          // （カテゴリ順では同じキャラが複数区画に出るため全出現を外す）。
          if (charFavoritesOnly && !v.isFavorite) {
            const items = cur.items.filter((c) => c.id !== v.id);
            const removed = cur.items.length - items.length;
            return { ...cur, items, total: cur.total === null ? null : Math.max(0, cur.total - removed) };
          }
          return { ...cur, items: cur.items.map((c) => (c.id === v.id ? { ...c, is_favorite: v.isFavorite } : c)) };
        });
      } else {
        setGroupChunk((cur) => {
          if (!cur) return cur;
          if (groupFavoritesOnly && !v.isFavorite) {
            const items = cur.items.filter((g) => g.id !== v.id);
            return { ...cur, items, total: Math.max(0, cur.total - (cur.items.length - items.length)) };
          }
          return { ...cur, items: cur.items.map((g) => (g.id === v.id ? { ...g, is_favorite: v.isFavorite } : g)) };
        });
      }
      return { prevHome, prevChunk, prevGroupChunk };
    },
    onError: (e, _v, context) => {
      if (context?.prevHome) queryClient.setQueryData<Home>(["home"], context.prevHome);
      if (context?.prevChunk) setChunkLoad(context.prevChunk);
      if (context?.prevGroupChunk) setGroupChunk(context.prevGroupChunk);
      setFavoriteError(errMsg(e, T.favorite.saveFailed));
    },
    onSuccess: (_data, v) => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: v.kind === "chat" ? ["chat", v.id] : ["group", v.id] });

    },
  });
  const favoriteErrorBlock = favoriteError ? (
    <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger)" }}>{favoriteError}</p>
  ) : null;
  // ランダム選択は「グループを追加」の
  // キャラ選択で誰も選ばずに次へ進んだ時の確認に移し、スケジュールは
  // グループタブ下部のスケジューリング欄から直接作る。
  const { importKick, importStatus, dismissImport, now: importNow } = useImportStatus();
  // 閉じた直後の即時非表示用。閉じたこと自体はサーバに記録されるため
  // （dismissImport）、画面を離れて戻っても再表示されない。
  const [importBannerDismissedFor, setImportBannerDismissedFor] = useState<string | null>(null);
  const importFinishedKey = importStatus.data?.finished_at ?? null;

  // タブと個人タブのコントロール（検索・並び替え・カテゴリ）は
  // キャラ一覧の読み込みを待たず先に表示する。
  // 読み込み中は同じ大きさのまま無効化して出し、データが届いた時に
  // 位置や大きさが変わらないようにする。仮のセル（骨格）は出さない:
  // 実セルへ切り替わる瞬間に大きさが変わってチカつくため、一覧の
  // 場所には読み込み表示だけを置く。
  // タブの選択表示は、ボタン列の裏の1枚の面を transform で滑らせる
  // （theme.css の .home-tab-indicator）。
  // 面の幅は内側の幅の1/3で、選択位置へその幅分ずつ移動する。
  const homeTabIndex = homeTab === "personal" ? 0 : homeTab === "group" ? 1 : 2;
  const tabBar = (
    <div
      className="relative mt-4 flex rounded-full p-1"
      style={{ background: "var(--tab-track)", border: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}
      role="tablist"
      aria-label={T.home.tabListAria}
    >
      <span
        aria-hidden="true"
        className="home-tab-indicator absolute top-1 bottom-1 left-1 rounded-full"
        style={{
          width: "calc((100% - 0.5rem) / 3)",
          background: "var(--tab-active)",
          border: "1px solid var(--tab-active-border)",
          boxShadow: "0 1px 4px rgba(0, 0, 0, 0.22)",
          transform: `translateX(${homeTabIndex * 100}%)`,
        }}
      />
      {(
        [
          { key: "personal", label: T.home.tabPersonal },
          { key: "group", label: T.home.tabGroup },
          { key: "novel", label: T.home.tabNovel },
        ] as const
      ).map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          aria-selected={homeTab === t.key}
          onClick={() => changeHomeTab(t.key)}
          className="home-tab no-press relative z-10 flex-1 rounded-full px-4 py-2 font-bold"
          style={{
            background: "transparent",
            color: homeTab === t.key ? "var(--text)" : "var(--dim)",
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
  // 一覧上部のボタン列: 見出し文字は置かず、個人タブは左にキャラ名
  // 検索、その右に「設定」「お気に入りのみ」「追加」を1行に並べる。
  // グループタブも同じ並びで右寄せにする。追加は一番右。
  // 設定とお気に入りのみはアイコンだけにして一行に収める
  // （名前は aria-label / title で示す）。
  // 追加ボタンは両タブとも「追加」に統一し、文字色は小説タブの
  // 「新規作成」と同じ白にする。
  const otherButton = (onClick: () => void, disabled: boolean = false) => (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={T.home.other}
      title={T.home.other}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full disabled:opacity-50"
      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="3.2" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.24.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
      </svg>
    </button>
  );
  const favoritesOnlyButton = (active: boolean, onClick: () => void, disabled: boolean = false) => (
    <button
      type="button"
      aria-pressed={active}
      aria-label={T.home.favoritesOnly}
      title={T.home.favoritesOnly}
      disabled={disabled}
      onClick={onClick}
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg leading-none disabled:opacity-50"
      style={
        active
          ? { background: "var(--accent-soft)", color: "var(--text)", border: "2px solid var(--accent)" }
          : { background: "var(--surface)", color: "var(--dim)", border: "2px solid var(--border)" }
      }
    >
      {/* 有効化されている時は黄色い★、OFFの時は灰色の☆。 */}
      <span aria-hidden="true" style={{ color: active ? "var(--gold)" : "var(--dim)" }}>
        {active ? "★" : "☆"}
      </span>
    </button>
  );
  const addButton = (label: string, onClick: () => void, disabled: boolean = false) => (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="shrink-0 rounded-full px-3 py-2 text-sm font-bold text-white disabled:opacity-50"
      style={{ background: "var(--accent-bg)" }}
    >
      {label}
    </button>
  );
  const groupControls = (opts: { disabled: boolean; showFavorites: boolean; createDisabled: boolean }) => (
    <div className="mt-4 flex flex-nowrap items-center justify-end gap-2">
      {otherButton(() => setShowGroupOtherMenu(true))}
      {opts.showFavorites &&
        favoritesOnlyButton(groupFavoritesOnly, () => changeGroupFavoritesOnly(!groupFavoritesOnly), opts.disabled)}
      {addButton(T.home.createGroup, () => go({ kind: "group-create" }), opts.createDisabled)}
    </div>
  );
  const personalControls = (disabled: boolean, cats: CategoryItem[], showFilters: boolean) => (
    <>
      <div className="mt-4 flex flex-nowrap items-center gap-2">
        {showFilters ? (
          <>
            <label className="sr-only" htmlFor="char-search">{T.home.searchLabel}</label>
            <input
              id="char-search"
              {...FIELDS.listHomeCharacters.search}
              type="search"
              disabled={disabled}
              value={searchQuery}
              onChange={(e) => changeSearchQuery(e.target.value)}
              placeholder={T.home.searchPlaceholder}
              className="min-w-0 flex-1 rounded-full px-4 py-2 text-sm disabled:opacity-50"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
          </>
        ) : (
          <span className="flex-1" />
        )}
        {otherButton(() => setShowOtherMenu(true), disabled)}
        {showFilters &&
          favoritesOnlyButton(charFavoritesOnly, () => changeCharFavoritesOnly(!charFavoritesOnly), disabled)}
        {addButton(T.home.addCharacter, () => go({ kind: "character-add" }), disabled)}
      </div>
      {/* 並び替え・カテゴリの操作行はスマホ幅でも折り返さず一行に収める。
          幅が足りない分はカテゴリ側が縮み、長いカテゴリ名は省略表示になる。 */}
      {showFilters && (
        <div className="mt-3 flex flex-nowrap items-center gap-2">
          <label className="shrink-0 text-xs font-bold whitespace-nowrap" style={{ color: "var(--dim)" }} htmlFor="char-sort">{T.home.sortLabel}</label>
          <select
            id="char-sort"
            disabled={disabled}
            value={sort}
            onChange={(e) => changeSort(e.target.value as CharSort)}
            className="shrink-0 rounded-full px-3 py-1.5 text-sm font-bold disabled:opacity-50"
            style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
          >
            <option value="newest">{T.home.sortNewest}</option>
            <option value="gojuon">{T.home.sortGojuon}</option>
            <option value="category">{T.home.sortCategory}</option>
          </select>
          <CategoryFilterSelect id="char-category-filter" categories={cats} value={categoryFilter} onChange={changeCategoryFilter} fixedWidth disabled={disabled} />
        </div>
      )}
    </>
  );
  const homeLoadingBlock = <LoadingIndicator label={T.common.loadingList} />;
  const importBanners = (
    <>
      {importStatus.data?.state === "running" && (
        <div className="mt-3 rounded-2xl px-4 py-3 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
          {T.importStatus.runningBanner(
            importStatus.data.started_at
              ? formatElapsed(elapsedSecondsSince(importStatus.data.started_at, importNow))
              : "",
          )}
        </div>
      )}
      {importStatus.data && (importStatus.data.state === "done" || importStatus.data.state === "failed") && !importStatus.data.dismissed && importFinishedKey && importBannerDismissedFor !== importFinishedKey && importStatus.data.finished_at && Date.now() - new Date(importStatus.data.finished_at).getTime() < 10 * 60 * 1000 && (
        <div className="mt-3 flex items-start gap-2 rounded-2xl px-4 py-3 text-sm" style={{ background: "var(--accent-soft)", color: importStatus.data.state === "failed" ? "var(--danger)" : "var(--text)" }} role="status">
          <p className="min-w-0 flex-1">
            {importStatus.data.state === "done" ? T.importStatus.doneBanner(importStatus.data.note) : T.importStatus.failedBanner(importStatus.data.note)}
          </p>
          <button type="button" onClick={() => { setImportBannerDismissedFor(importFinishedKey); dismissImport.mutate(importFinishedKey); }} aria-label={T.importStatus.dismissAria} className="shrink-0 text-sm font-bold" style={{ color: "var(--dim)" }}>
            ×
          </button>
        </div>
      )}
    </>
  );
  // お気に入りの印: セルの右上に★を重ねて表示する。
  // 小説一覧の★と同じ黄色（--gold）。タップは素通しさせる
  // （pointer-events-none）。
  const renderFavoriteStar = (small: boolean = false) => (
    <span
      className={`pointer-events-none absolute leading-none ${small ? "top-1.5 right-1.5 text-xs" : "top-2 right-2 text-sm"}`}
      style={{ color: "var(--gold)" }}
      role="img"
      aria-label={T.home.favoriteMarkAria}
    >
      ★
    </span>
  );

  // 一覧セルの最終会話日時の表記（当日: HH:mm、昨日: 昨日、今年: M/D、前年以前: YYYY/M/D）。
  const formatListActivityTime = (iso: string | null | undefined): string => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    if (startOfTarget === startOfToday) {
      return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
    const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
    if (startOfTarget === startOfYesterday) return "昨日";
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getMonth() + 1}/${d.getDate()}`;
    }
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };

  // キャラ1件の描画（一覧表示の行のみ）。
  // セルの高さは最初から60pxに固定する。
  // 画像の読み込み完了や順次表示の追加で大きさが変わることはない。
  const renderCharRow = (c: CharacterItem, eager: boolean = false, anchorId: string = `char-${c.id}`) => {
    const activityLabel = formatListActivityTime(c.last_activity_at);
    const hasRightBadges =
      c.request_status !== "none" ||
      c.voice_generating ||
      (c.unreplied_count > 0 && c.request_status === "none");
    return (
    <div
      key={anchorId}
      className="list-cell relative flex h-[60px] shrink-0 items-center gap-3 overflow-hidden rounded-2xl px-3 py-2"
      style={{
        background: "var(--surface)",
        // グループ一覧と同じく、自動が有効で残り回数が残っている間だけ
        // 明るい青の枠を付ける。残り0では通常表示に戻る（透明な枠で幅を
        // そろえ、枠の有無でレイアウトがずれないようにする）。
        border: autoFrameActive(c.auto_topic_active, c.auto_topic_remaining)
          ? "2px solid var(--auto-frame)"
          : "2px solid transparent",
      }}
    >
      {c.is_favorite && renderFavoriteStar(true)}
      <button
        type="button"
        onClick={() => openView({ kind: "chat", characterId: c.id, unreadFromSeq: c.first_unread_seq })}
        className="list-cell-main flex h-full min-w-0 flex-1 items-center gap-3 text-left"
        aria-label={T.home.openChatAria(c.display_name, c.unread_count, autoFrameActive(c.auto_topic_active, c.auto_topic_remaining) ? c.auto_topic_remaining : 0)}
      >
        <span className="relative block h-10 w-10 shrink-0">
          <Avatar imageUrl={c.image_url} name={c.display_name} themeColor={c.theme_color} size={40} eager={eager} />
          <UnreadBadge count={c.unread_count} />
        </span>
        <span className="flex h-10 min-w-0 flex-1 flex-col justify-center">
          <span className="flex h-6 min-w-0 shrink-0 items-center gap-2">
            <span className="font-display min-w-0 truncate text-base leading-6 font-bold" style={{ color: "var(--text)" }}>{c.display_name}</span>
            <AutoRemainingBadge active={c.auto_topic_active} remaining={c.auto_topic_remaining} />
          </span>
          {(c.last_message_preview_hidden || c.last_message_preview) && (
            <span className="block h-4 shrink-0 truncate text-xs leading-4" style={{ color: "var(--dim)" }}>
              {c.last_message_preview_hidden ? T.requestBanner.voiceGenerating : c.last_message_preview}
            </span>
          )}
        </span>
        {(hasRightBadges || activityLabel) && (
          <span className="flex max-w-[45%] shrink-0 flex-col items-end justify-center gap-1">
            {hasRightBadges && (
              <span className="flex max-w-full items-center gap-1.5">
                <StatusBadge status={c.request_status} />
                <VoiceGeneratingBadge active={c.voice_generating} />
                <UnrepliedBadge count={c.unreplied_count} status={c.request_status} />
              </span>
            )}
            {activityLabel && (
              <span
                className="text-[11px] leading-none whitespace-nowrap tabular-nums"
                style={{ color: "var(--dim)", opacity: 0.7 }}
              >
                {activityLabel}
              </span>
            )}
          </span>
        )}
      </button>
      {/* 設定ボタンはグループ一覧のセルと同じ「⋯」に統一。 */}
      <button
        type="button"
        onClick={(e) => {
          if (menuChar?.anchorId === anchorId) {
            setMenuChar(null);
          } else {
            const r = e.currentTarget.getBoundingClientRect();
            setMenuChar({ character: c, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right }, anchorId });
          }
        }}
        data-cell-menu-anchor={anchorId}
        aria-haspopup="menu"
        aria-expanded={menuChar?.anchorId === anchorId}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base leading-none"
        style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
        aria-label={T.home.settingsAria(c.display_name)}
      >
        ⋯
      </button>
    </div>
    );
  };

  // カテゴリ順の区画見出しと一覧描画。
  // 区画は直接割り当てられた一番子のカテゴリごとで、親が共通でも
  // 子カテゴリ同士はまとめない。見出しにはカテゴリ名と、親までの
  // 経路（ある場合）を小さく添える。未分類は「未分類」の区画に入る。
  // ページの途中で区画が変わる時と、ページ先頭（前のページから区画が
  // 続いていても）見出しを出す。複数カテゴリのキャラは各区画に現れる。
  // 見出しはボタンで、押すと区画を開閉できる（既定は展開。閉じた
  // 区画のキャラは表示せず、見出しだけが残る。ページ分けの対象は
  // 従来通り出現列全体で、閉じてもページ構成は変わらない）。
  const renderCategoryHeading = (
    sectionId: number | null,
    cats: CategoryItem[],
    className: string,
  ) => {
    const byId = new Map(cats.map((c) => [c.id, c]));
    const cat = sectionId === null ? undefined : byId.get(sectionId);
    const ancestors: string[] = [];
    const seen = new Set<number>();
    let parentId = cat?.parent_id ?? null;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      ancestors.unshift(parent.name);
      parentId = parent.parent_id ?? null;
    }
    const collapsed = isCategorySectionCollapsed(sectionId);
    const title = cat ? cat.name : T.common.uncategorized;
    return (
      <h3 key={`section-${sectionId ?? "none"}`} className={className}>
        <button
          type="button"
          onClick={() => toggleCategorySection(sectionId)}
          aria-expanded={!collapsed}
          aria-label={T.common.sectionToggleAria(title, !collapsed)}
          className="no-press flex w-full items-center gap-2 rounded-2xl px-4 py-2 text-left"
          style={{ background: "var(--surface-alt)" }}
        >
          <span className="font-display min-w-0 truncate text-sm font-black" style={{ color: "var(--text)" }}>
            {title}
          </span>
          {ancestors.length > 0 && (
            <span className="min-w-0 truncate text-xs" style={{ color: "var(--dim)" }}>
              {ancestors.join(" › ")}
            </span>
          )}
          <span aria-hidden="true" className="ml-auto shrink-0 text-sm font-bold" style={{ color: "var(--dim)" }}>
            {collapsed ? "▸" : "▾"}
          </span>
        </button>
      </h3>
    );
  };

  // 個人一覧の描画（一覧表示の行）。occurrences は表示順の
  // 出現列で、grouped（カテゴリ順）の時は区画見出しを挟む。
  const renderCharacterList = (
    occurrences: { item: CharacterItem; sectionId: number | null }[],
    cats: CategoryItem[],
    grouped: boolean,
  ) => {
    const nodes: ReactNode[] = [];
    occurrences.forEach((occ, i) => {
      const anchorId = grouped ? `char-${occ.sectionId ?? "none"}-${occ.item.id}` : `char-${occ.item.id}`;
      if (grouped && (i === 0 || occurrences[i - 1]?.sectionId !== occ.sectionId)) {
        nodes.push(
          renderCategoryHeading(occ.sectionId, cats, "mt-3 first:mt-0"),
        );
      }
      // 閉じた区画のキャラは表示しない（見出しだけ残す）。
      if (grouped && isCategorySectionCollapsed(occ.sectionId)) return;
      nodes.push(renderCharRow(occ.item, i < 10, anchorId));
    });
    return <div className="mt-4 flex flex-col gap-2">{nodes}</div>;
  };

  // シート類は逐次表示中（全件取得前）でも開けるよう、両方の描画で共用する。
  // 全キャラを必要とするシート（出力）は、全件取得が済むまで
  // 開くのを待つ（openCharExport）。それ以外は届いた分のキャラ・カテゴリで足りる。
  // キャラクターを追加・グループを作るはページ遷移で、ページ側で取得する。
  // グループ1件の描画（全件取得後と逐次表示で共用）。
  const renderGroupRow = (g: GroupItem) => (

            <div
              key={g.id}
              className="list-cell relative flex h-20 w-full shrink-0 items-center gap-2 overflow-hidden rounded-3xl p-4"
              style={{
                background: "var(--surface)",
                // 「自動設定」が有効で自動投稿の残り回数が残っている
                // グループ、またはそのグループを対象にするスケジュールが
                // 1個以上あるグループは、枠色を少し変えて一覧から分かる
                // ようにする。自動は明るい青、スケジュールはそれより暗い
                // 青で、両方ある時は自動の色を優先する。自動が有効でも
                // 残り回数が0になったら自動の枠色は付けず、通常表示に
                // 戻る（スケジュールの枠色はそのまま効く）。どちらも無い
                // グループは従来通り枠なし（透明な枠で幅だけそろえ、
                // 有効な行とレイアウトがずれないようにする）。
                border: autoFrameActive(g.auto_topic_active, g.auto_topic_remaining)
                  ? "2px solid var(--auto-frame)"
                  : g.scheduled
                    ? "2px solid var(--schedule-frame)"
                    : "2px solid transparent",
              }}
            >
              {g.is_favorite && renderFavoriteStar()}
              <button
                type="button"
                onClick={() => openView({ kind: "group", groupId: g.id, unreadFromSeq: g.first_unread_seq })}
                className="list-cell-main flex h-full min-w-0 flex-1 items-center gap-3 text-left"
                aria-label={T.home.openGroupAria(g.name, g.unread_count, autoFrameActive(g.auto_topic_active, g.auto_topic_remaining) ? g.auto_topic_remaining : 0, g.scheduled)}
              >
                <span className="flex h-10 shrink-0 -space-x-3">
                  {g.member_image_urls.slice(0, 3).map((url, i) => (
                    <Avatar key={i} imageUrl={url} name={g.member_names[i] ?? "?"} themeColor={g.member_theme_colors[i] ?? ""} size={40} />
                  ))}
                </span>
                <span className="flex h-11 min-w-0 flex-1 flex-col justify-center">
                  <span className="flex h-6 min-w-0 shrink-0 items-center gap-2">
                    <span className="font-display block min-w-0 truncate leading-6 font-bold" style={{ color: "var(--text)" }}>{g.name}</span>
                    {g.status === "dissolved" && (
                      <span className="shrink-0 text-xs leading-4" style={{ color: "var(--dim)" }}>
                        {T.home.groupDissolved}
                      </span>
                    )}
                    <AutoRemainingBadge active={g.auto_topic_active} remaining={g.auto_topic_remaining} />
                    <ScheduleBadge scheduled={g.scheduled} />
                  </span>
                  <span className="block h-5 shrink-0 truncate text-sm leading-5" style={{ color: "var(--dim)" }}>
                    {g.last_message_preview_hidden
                      ? T.requestBanner.voiceGenerating
                      : g.last_message_preview !== ""
                        ? g.last_message_speaker !== ""
                          ? `${g.last_message_speaker}：${g.last_message_preview}`
                          : g.last_message_preview
                        : ""}
                  </span>
                </span>
                {(() => {
                  const groupActivityLabel = formatListActivityTime(g.last_activity_at);
                  const hasGroupRightBadges =
                    g.unread_count > 0 ||
                    g.request_status !== "none" ||
                    g.voice_generating ||
                    (g.unreplied_count > 0 && g.request_status === "none");
                  if (!hasGroupRightBadges && !groupActivityLabel) return null;
                  return (
                    <span className="flex shrink-0 flex-col items-end justify-center gap-1">
                      {hasGroupRightBadges && (
                        <span className="flex items-center gap-1.5">
                          {g.unread_count > 0 && (
                            <span
                              className="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full px-1 text-xs font-black text-white"
                              style={{ background: "var(--danger)" }}
                            >
                              {g.unread_count}
                            </span>
                          )}
                          <StatusBadge status={g.request_status} />
                          <VoiceGeneratingBadge active={g.voice_generating} />
                          {g.unreplied_count > 0 && g.request_status === "none" && (
                            <span className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap" style={{ background: "var(--pending-soft)", color: "var(--pending)" }}>
                              {T.status.unreplied(g.unreplied_count)}
                            </span>
                          )}
                        </span>
                      )}
                      {groupActivityLabel && (
                        <span
                          className="text-[11px] leading-none whitespace-nowrap tabular-nums"
                          style={{ color: "var(--dim)", opacity: 0.7 }}
                        >
                          {groupActivityLabel}
                        </span>
                      )}
                    </span>
                  );
                })()}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  if (menuGroup?.group.id === g.id) {
                    setMenuGroup(null);
                  } else {
                    setDeleteGroupError("");
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenuGroup({ group: g, anchor: { top: r.top, bottom: r.bottom, left: r.left, right: r.right } });
                  }
                }}
                data-cell-menu-anchor={`group-${g.id}`}
                aria-haspopup="menu"
                aria-expanded={menuGroup?.group.id === g.id}
                aria-label={T.home.groupMenuAria(g.name)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base leading-none"
                style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
              >
                ⋯
              </button>
            </div>
  );

  const sheetCharacters = home.data?.characters ?? chunkLoad?.items ?? [];
  const sheetCategories = home.data?.categories ?? chunkLoad?.categories ?? [];
  const sheets = (
    <>
      {showOtherMenu && (
        <OtherMenuSheet
          onClose={() => setShowOtherMenu(false)}
          onThemeColor={() => { setShowThemeColor(true); setShowOtherMenu(false); }}
          onExportCharacters={() => { openCharExport(); setShowOtherMenu(false); }}
          onCategoryManage={() => { setShowCategoryManage(true); setShowOtherMenu(false); }}
        />
      )}
      {showGroupOtherMenu && (
        <GroupOtherSheet
          autoDelete={settingsAutoDelete}
          retentionDays={settingsRetentionDays}
          disabled={globalSettings.isPending || saveGlobalSettings.isPending}
          saveFailed={saveGlobalSettings.isError}
          onChangeAutoDelete={(v) => saveSettings({ group_auto_delete_enabled: v })}
          onChangeRetention={(v) => saveSettings({ group_retention_days: v })}
          onClose={() => setShowGroupOtherMenu(false)}
        />
      )}
      {showThemeColor && (
        <ThemeColorSheet
          value={settingsTheme}
          disabled={globalSettings.isPending}
          saveFailed={saveGlobalSettings.isError}
          onChange={changeThemeColor}
          onClose={() => setShowThemeColor(false)}
        />
      )}
      {showCharExport && (
        <CharacterExportSheet characters={sheetCharacters} categories={sheetCategories} sort={sort} onClose={() => setShowCharExport(false)} />
      )}
      {scheduleSheet && schedulesQuery.data && (
        <ScheduleEditSheet
          initial={scheduleSheet.mode === "edit" ? scheduleSheet.schedule : null}
          eligibleGroups={schedulesQuery.data.eligible_groups}
          categories={sheetCategories}
          onClose={() => setScheduleSheet(null)}
        />
      )}
      {showCategoryManage && (
        <CategoryManageSheet categories={sheetCategories} onClose={() => setShowCategoryManage(false)} />
      )}
      {menuChar && (
        <CharacterCellMenuPopover
          character={menuChar.character}
          anchor={menuChar.anchor}
          anchorId={menuChar.anchorId}
          onClose={() => setMenuChar(null)}
          onEditSettings={() => setEditSettingsChar(menuChar.character)}
          onEditImage={() => setImageEditChar(menuChar.character)}
          onRename={() => setRenameChar(menuChar.character)}
          onSetCategory={() => setCategoryAssignChar(menuChar.character)}
          onVoiceSettings={() => setVoiceChar(menuChar.character)}
          onDelete={() => setConfirmDeleteChar(menuChar.character)}
          favorite={{
            isFavorite: menuChar.character.is_favorite,
            disabled: favoriteToggle.isPending,
            onToggle: () =>
              favoriteToggle.mutate({ kind: "chat", id: menuChar.character.id, isFavorite: !menuChar.character.is_favorite }),
          }}
        />
      )}
      {categoryAssignChar && (
        <CategoryAssignSheet
          character={categoryAssignChar}
          categories={sheetCategories}
          onClose={() => setCategoryAssignChar(null)}
        />
      )}
      {editSettingsChar && (
        <CharacterSettingsEditSheet character={editSettingsChar} onClose={() => setEditSettingsChar(null)} />
      )}
      {voiceChar && (
        <CharacterVoiceSheet characterId={voiceChar.id} characterName={voiceChar.display_name} onClose={() => setVoiceChar(null)} />
      )}
      {renameChar && (
        <RenameCharacterSheet character={renameChar} onClose={() => setRenameChar(null)} />
      )}
      {imageEditChar && (
        <ImageEditSheet
          characterId={imageEditChar.id}
          characterName={imageEditChar.display_name}
          currentImageUrl={imageEditChar.image_url}
          sourceImageUrl={imageEditChar.source_image_url}
          onClose={() => setImageEditChar(null)}
        />
      )}
      {confirmDeleteChar && (
        <ConfirmSheet
          title={T.home.deleteCharacterTitle(confirmDeleteChar.display_name)}
          body={T.home.deleteCharacterBody}
          confirmLabel={T.common.deleteConfirm}
          busy={deleteChar.isPending}
          onCancel={() => setConfirmDeleteChar(null)}
          onConfirm={() => deleteChar.mutate(confirmDeleteChar.id)}
        />
      )}
      {menuGroup && (
        <GroupListMenuPopover
          group={menuGroup.group}
          anchor={menuGroup.anchor}
          onClose={() => setMenuGroup(null)}
          onDelete={() => setConfirmDeleteGroup(menuGroup.group)}
          favoriteDisabled={favoriteToggle.isPending}
          onToggleFavorite={() =>
            favoriteToggle.mutate({ kind: "group", id: menuGroup.group.id, isFavorite: !menuGroup.group.is_favorite })}
        />
      )}
      {confirmDeleteGroup && (
        <ConfirmSheet
          title={T.group.deleteConfirmTitle}
          body={T.group.deleteConfirmBody}
          confirmLabel={T.common.deleteConfirm}
          busy={deleteGroupFromList.isPending}
          onCancel={() => setConfirmDeleteGroup(null)}
          onConfirm={() => deleteGroupFromList.mutate(confirmDeleteGroup.id)}
        />
      )}
    </>
  );

  const globalSettingsAndLogs = (
    <>
      {/* 全体設定: 項目が増えたため、ボタンから別ウィンドウ（シート）を
          開いて設定する形にした。項目群と
          保存先は従来通り。 */}
      <div className="mt-10">
        <button
          type="button"
          onClick={() => {
            setGlobalSettingsPage("main");
            setShowGlobalSettings(true);
          }}
          aria-haspopup="dialog"
          className="w-full rounded-full px-5 py-2.5 font-bold"
          style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.home.globalSettingsHeading}
        </button>
      </div>
      {showGlobalSettings && (
        <div
          // 全体設定も音声設定ページも、他のウィンドウと同じく
          // Muse のフッター分を避ける。
          className="sheet-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={globalSettingsPage === "voice" ? T.voice.heading : T.home.globalSettingsAria}
          {...globalSettingsBackdrop}
        >
          <div ref={globalSettingsScrollRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
            <SheetHeader title={globalSettingsPage === "voice" ? T.voice.heading : T.home.globalSettingsHeading} closeAria={T.common.close} onClose={() => setShowGlobalSettings(false)} />
            {globalSettingsPage === "main" && (
            <>
        <label className="mt-4 flex items-start gap-3">
          <input
            type="checkbox"
            checked={settingsNotify}
            disabled={globalSettings.isPending || saveGlobalSettings.isPending}
            onChange={(e) => saveSettings({ notify_reply: e.target.checked })}
            aria-label={T.home.notifyReply}
            className="mt-0.5 h-5 w-5 shrink-0"
            style={{ accentColor: "var(--accent)" }}
          />
          <span>
            <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.notifyReply}</span>
            <span className="mt-1 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.home.notifyReplyDesc}
            </span>
          </span>
        </label>

        {/* エラーが出た時にMuseに通知する: 既定 ON。
            位置は「返信が届いたらMuseに通知する」の直下。
            ログイン切れ・形式エラーなどで自動再試行・自動修正を
            使い切って処理が止まった時だけ通知する。 */}
        <label className="mt-5 flex items-start gap-3">
          <input
            type="checkbox"
            checked={settingsNotifyError}
            disabled={globalSettings.isPending || saveGlobalSettings.isPending}
            onChange={(e) => saveSettings({ notify_error: e.target.checked })}
            aria-label={T.home.notifyError}
            className="mt-0.5 h-5 w-5 shrink-0"
            style={{ accentColor: "var(--accent)" }}
          />
          <span>
            <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.notifyError}</span>
            <span className="mt-1 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.home.notifyErrorDesc}
            </span>
          </span>
        </label>

        {/* 生成後に推敲する: 既定 OFF。
            位置は「エラーが出た時にMuseに通知する」の一個下。
            ON の時は返信生成後に同じ生成エンジンで推敲して補正した
            最終文を保存するため、生成に時間がかかる旨を説明文に書く。 */}
        <label className="mt-5 flex items-start gap-3">
          <input
            type="checkbox"
            checked={settingsPolish}
            disabled={globalSettings.isPending || saveGlobalSettings.isPending}
            onChange={(e) => saveSettings({ polish_after_generation: e.target.checked })}
            aria-label={T.home.polishAfterGeneration}
            className="mt-0.5 h-5 w-5 shrink-0"
            style={{ accentColor: "var(--accent)" }}
          />
          <span>
            <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.polishAfterGeneration}</span>
            <span className="mt-1 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.home.polishAfterGenerationDesc}
            </span>
          </span>
        </label>

        {/* アバター管理との連携に ON/OFF は無い。連携先が設定されて
            いれば一括取り込み・カテゴリ反映はボタンを押した時に
            実行できるため、設定済みの環境ではここに何も出さない。
            未接続の環境だけ、見出し（グレーアウト）と Muse へ
            連携先設定を頼む依頼文（通常の濃さ）を表示する
            （依頼文はこの全体設定だけ。他の導線は短い理由文のまま）。 */}
        {!settingsAvatarToolAvailable && (
          <div className="mt-5">
            <span className="block text-sm font-bold opacity-50" style={{ color: "var(--text)" }}>{T.home.avatarLink}</span>
            <span className="mt-1 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.home.avatarLinkToolRequired}
            </span>
          </div>
        )}

        {/* 音声読み上げ: 推敲の項目より下に置き、
            設定自体はこのウィンドウ内の別ページで開く。「音声設定」
            ボタンでページを切り替える。 */}
        <div className="mt-5 flex items-center justify-between gap-3">
          <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.voice.heading}</span>
          <button
            type="button"
            onClick={() => setGlobalSettingsPage("voice")}
            className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.voice.settingsPageButton}
          </button>
        </div>

        {/* 上級者向け: プロンプト確認ページへの入口。
            「返信を考えるAI」の上に置き、押すと全体設定を閉じて
            プロンプト確認ページへ移動する（ウィンドウではない）。 */}
        <div className="mt-5 flex items-center justify-between gap-3">
          <span className="text-sm font-bold" style={{ color: "var(--text)" }}>{T.home.advanced}</span>
          <button
            type="button"
            onClick={() => { setShowGlobalSettings(false); go({ kind: "prompts" }); }}
            className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.home.promptsButton}
          </button>
        </div>

        {/* 返信を考えるAI: 音声読み上げの下に置く全体適用の選択。
            Antigravity CLI / Claude / GitHub Copilot / Codex CLI / Gemini の時だけそのエンジンの
            モデルのプルダウンを出し、選択中のAIの注意点（Copilot /
            Codex はメリット・デメリット）をその下に表示する。Muse の
            時はモデル欄自体を
            出さない（実行側のモデルはアプリからは選べないため）。 */}
        <div className="mt-5">
          <label className="text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="reply-engine">{T.home.replyEngine}</label>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              id="reply-engine"
              {...FIELDS.saveGlobalSettings.reply_engine}
              value={settingsEngine}
              disabled={globalSettings.isPending || saveGlobalSettings.isPending}
              onChange={(e) => changeReplyEngine(e.target.value as "antigravity" | "claude" | "muse" | "copilot" | "codex" | "gemini")}
              className="rounded-full px-3 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {/* 並びは Muse が一番上（未設定時のデフォルト）、他は
                  表示名のアルファベット順。 */}
              <option value="muse">{T.home.engineMuse}</option>
              <option value="antigravity">{T.home.engineAntigravity}</option>
              <option value="claude">{T.home.engineClaude}</option>
              <option value="codex">{T.home.engineCodex}</option>
              <option value="gemini">{T.home.engineGemini}</option>
              <option value="copilot">{T.home.engineCopilot}</option>
            </select>
            {settingsEngine === "antigravity" && (
              <>
                <label className="text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="antigravity-model">{T.home.antigravityModel}</label>
                <ModelPicker
                  engine="antigravity"
                  value={settingsAntigravityModel}
                  commitOn="blur"
                  selectId="antigravity-model"
                  ariaLabel={T.home.antigravityModel}
                  disabled={globalSettings.isPending || saveGlobalSettings.isPending}
                  fieldProps={FIELDS.saveGlobalSettings.antigravity_model}
                  onChange={(model) => saveSettings({ antigravity_model: model })}
                  selectClassName="rounded-full px-3 py-1.5 text-sm font-bold"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </>
            )}
            {settingsEngine === "claude" && (
              <>
                <label className="text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="claude-model">{T.home.claudeModel}</label>
                <ModelPicker
                  engine="claude"
                  value={settingsModel}
                  commitOn="blur"
                  selectId="claude-model"
                  ariaLabel={T.home.claudeModel}
                  disabled={globalSettings.isPending || saveGlobalSettings.isPending}
                  fieldProps={FIELDS.saveGlobalSettings.claude_model}
                  onChange={(model) => saveSettings({ claude_model: model })}
                  selectClassName="rounded-full px-3 py-1.5 text-sm font-bold"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </>
            )}
            {settingsEngine === "copilot" && (
              <>
                <label className="text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="copilot-model">{T.home.copilotModel}</label>
                <ModelPicker
                  engine="copilot"
                  value={settingsCopilotModel}
                  commitOn="blur"
                  selectId="copilot-model"
                  ariaLabel={T.home.copilotModel}
                  disabled={globalSettings.isPending || saveGlobalSettings.isPending}
                  fieldProps={FIELDS.saveGlobalSettings.copilot_model}
                  onChange={(model) => saveSettings({ copilot_model: model })}
                  selectClassName="rounded-full px-3 py-1.5 text-sm font-bold"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </>
            )}
            {settingsEngine === "codex" && (
              <>
                <label className="text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="codex-model">{T.home.codexModel}</label>
                <ModelPicker
                  engine="codex"
                  value={settingsCodexModel}
                  commitOn="blur"
                  selectId="codex-model"
                  ariaLabel={T.home.codexModel}
                  disabled={globalSettings.isPending || saveGlobalSettings.isPending}
                  fieldProps={FIELDS.saveGlobalSettings.codex_model}
                  onChange={(model) => saveSettings({ codex_model: model })}
                  selectClassName="rounded-full px-3 py-1.5 text-sm font-bold"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </>
            )}
            {settingsEngine === "gemini" && (
              <>
                <label className="text-xs font-bold" style={{ color: "var(--dim)" }} htmlFor="gemini-model">{T.home.geminiModel}</label>
                <ModelPicker
                  engine="gemini"
                  value={settingsGeminiModel}
                  commitOn="blur"
                  selectId="gemini-model"
                  ariaLabel={T.home.geminiModel}
                  disabled={globalSettings.isPending || saveGlobalSettings.isPending}
                  fieldProps={FIELDS.saveGlobalSettings.gemini_model}
                  onChange={(model) => saveSettings({ gemini_model: model })}
                  selectClassName="rounded-full px-3 py-1.5 text-sm font-bold"
                  selectStyle={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
              </>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.home.replyEngineDesc}
          </p>
          {/* 未導入・未ログイン・ログイン切れの警告は、選択中のAIに
              ついてだけ赤色で出す（全てのAIを
              連動させる人は想定しないため、選択していないAIの未設定
              警告は出さない。選択自体は禁止しない）。 */}
          <EngineWarning status={globalSettings.data?.engine_status} engine={settingsEngine} />
          <p className="mt-2 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {settingsEngine === "muse" ? T.home.engineMuseCaution : settingsEngine === "copilot" ? T.home.engineCopilotCaution : settingsEngine === "codex" ? T.home.engineCodexCaution : settingsEngine === "gemini" ? T.home.engineGeminiCaution : settingsEngine === "antigravity" ? T.home.engineAntigravityCaution : T.home.engineClaudeCaution}
          </p>
        </div>
        {saveGlobalSettings.isError && (
          <p className="mt-2 text-xs font-bold" style={{ color: "var(--danger)" }}>{T.home.globalSettingsSaveFailed}</p>
        )}
            </>
            )}
            {globalSettingsPage === "voice" && (
            <div className="mt-2">
              <button
                type="button"
                onClick={() => setGlobalSettingsPage("main")}
                className="rounded-full px-3 py-1.5 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                ← {T.voice.backToGlobalSettings}
              </button>
              <div className="mt-3">
                <VoiceGlobalSettings />
              </div>
            </div>
            )}
            <button
              type="button"
              onClick={() => setShowGlobalSettings(false)}
              className="mt-5 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {T.common.close}
            </button>
          </div>
        </div>
      )}

      {/* 全体ログ（履歴ページ）への入口。目立たない形でページ下部に置く。 */}
      <div className="mt-8 text-center">
        <button
          type="button"
          onClick={() => go({ kind: "logs" })}
          className="plain-link-btn px-3 py-1.5 text-xs"
          style={{ color: "var(--dim)", opacity: 0.7 }}
        >
          {T.home.logsLink}
        </button>
      </div>

    </>
  );

  // 全件データがまだ無い間: 個人タブは逐次取得で届いた分を上から表示し、
  // グループタブは表示中ページ分を先に表示し、小説タブはそのまま
  // 一覧を出す。タブ・検索・並び替え・カテゴリ・追加ボタンは
  // 読み込みを待たず操作できる（条件変更で取り直す）。
  if (!homeLoaded || !home.data) {
    const chunkItems = chunkLoad?.items ?? [];
    const chunkCategories = chunkLoad?.categories ?? [];
    // カテゴリ順かどうかは、届いた項目の実効の並び替え（prefs）が正。
    // 条件変更直後、取り直しが届くまでは前の並びの項目が出ているため。
    const chunkGrouped = (chunkLoad?.prefs?.sort ?? sort) === "category";
    const chunkEmpty =
      chunkLoad != null &&
      chunkLoad.total === 0 &&
      chunkLoad.totalCharacters != null &&
      chunkLoad.totalCharacters > 0;
    // 逐次表示中のページ送り。総数は最初の単位の応答で分かるため、
    // それ以降は1ページを超えていればグループ一覧と同じ形で出す。
    // 表示中の項目が属するページは chunkLoad.params.page が正
    // （ページ送り直後、取り直しの最初の単位が届くまでは前のページの
    // 項目が出ているため）。
    const chunkTotal = chunkLoad?.total ?? 0;
    const chunkPageCount = Math.max(1, Math.ceil(chunkTotal / CHAR_PAGE_SIZE));
    const chunkPage = Math.min(chunkLoad?.params.page ?? charPage, chunkPageCount - 1);
    const loadErrorBlock = (
      <div className="px-4 py-12 text-center">
        <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
        <button
          type="button"
          onClick={() => {
            // 逐次取得と全件取得の両方をやり直す。
            setChunkLoad(null);
            setChunkParams((prev) => ({ ...prev }));
            setFullHomeWanted(true);
            void home.refetch();
          }}
          className="mt-3 rounded-full px-5 py-2 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.common.reload}
        </button>
      </div>
    );
    return (
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        {tabBar}
        {importBanners}
        <NovelCompletionNotices go={go} />
        <ImportApprovalCell />
        <ReviewApprovalCells />
        <CharacterCreateCells />
        {homeTab === "personal" && (
          <section aria-label={T.home.charactersSectionAria}>
            {personalControls(
              false,
              chunkCategories,
              chunkLoad?.totalCharacters == null || chunkLoad.totalCharacters > 0,
            )}
            {favoriteErrorBlock}
            {home.error && chunkItems.length === 0 && !chunkEmpty ? (
              loadErrorBlock
            ) : chunkEmpty || chunkItems.length > 0 ? (
              // 前回の一覧を裏に見せたまま、再取得中は表に
              // 「読み込み中」を重ねる（操作は妨げない）。
              <div className="relative">
                {chunkEmpty ? (
                  <p className="mt-4 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
                    {(chunkLoad?.params.search ?? searchQuery).trim() !== ""
                      ? T.home.searchEmpty
                      : (chunkLoad?.params.favoritesOnly ?? charFavoritesOnly) &&
                          (chunkLoad?.params.categoryFilter ?? categoryFilter) === "all"
                        ? T.home.favoritesOnlyEmptyCharacters
                        : T.home.categoryFilterEmpty}
                  </p>
                ) : (
                  <>
                    {renderCharacterList(
                      chunkItems.map((c) => ({ item: c, sectionId: c.category_section_id })),
                      chunkCategories,
                      chunkGrouped,
                    )}
                    {!chunkLoad?.done && !charRefreshing && (
                      <p className="mt-4 text-center text-sm" role="status" style={{ color: "var(--dim)" }}>
                        {T.common.loading}
                      </p>
                    )}
                    <PageNav page={chunkPage} pageCount={chunkPageCount} total={chunkTotal} onChange={changeCharPage} />
                    {home.error && (
                      <div className="mt-4 text-center">
                        <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
                        <button
                          type="button"
                          onClick={() => void home.refetch()}
                          className="mt-2 rounded-full px-5 py-2 font-bold"
                          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                        >
                          {T.common.reload}
                        </button>
                      </div>
                    )}
                  </>
                )}
                <ListRefreshOverlay show={charRefreshing} />
              </div>
            ) : (
              homeLoadingBlock
            )}
          </section>
        )}
        {homeTab === "group" && (
          <>
          <section aria-label={T.home.groupsSectionAria}>
            {groupControls({
              disabled: false,
              showFavorites: true,
              createDisabled: groupChunk?.totalCharacters === 0,
            })}
            {favoriteErrorBlock}
            {deleteGroupError && (
              <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger)" }}>{deleteGroupError}</p>
            )}
            {groupChunk ? (
              // 前回の一覧を裏に見せたまま、再取得中は表に
              // 「読み込み中」を重ねる（操作は妨げない）。
              <div className="relative">
                {groupChunk.total === 0 ? (
                  groupChunk.favoritesOnly ? (
                    <p className="mt-3 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
                      {T.home.favoritesOnlyEmpty}
                    </p>
                  ) : (
                    <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
                      {T.home.noGroups}
                    </p>
                  )
                ) : (
                  <>
                    <div className="mt-3 flex flex-col gap-3">
                      {groupChunk.items.map((g) => renderGroupRow(g))}
                    </div>
                    <PageNav
                      page={groupChunk.page}
                      pageCount={Math.max(1, Math.ceil(groupChunk.total / GROUP_PAGE_SIZE))}
                      total={groupChunk.total}
                      onChange={changeGroupPage}
                    />
                  </>
                )}
                {(home.error || groupChunkFailed) && (
                  <div className="mt-4 text-center">
                    <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
                    <button
                      type="button"
                      onClick={() => {
                        setGroupChunkFailed(false);
                        setGroupRefreshing(true);
                        setGroupChunkSeq((seq) => seq + 1);
                        setFullHomeWanted(true);
                        void home.refetch();
                      }}
                      className="mt-2 rounded-full px-5 py-2 font-bold"
                      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    >
                      {T.common.reload}
                    </button>
                  </div>
                )}
                <ListRefreshOverlay show={groupRefreshing} />
              </div>
            ) : home.error || groupChunkFailed ? (
              <div className="px-4 py-12 text-center">
                <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
                <button
                  type="button"
                  onClick={() => {
                    setGroupChunkFailed(false);
                    setGroupChunkSeq((seq) => seq + 1);
                    setFullHomeWanted(true);
                    void home.refetch();
                  }}
                  className="mt-3 rounded-full px-5 py-2 font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.common.reload}
                </button>
              </div>
            ) : (
              homeLoadingBlock
            )}
          </section>
          <SchedulingSection
            data={schedulesQuery.data}
            isPending={schedulesQuery.isPending}
            isError={!!schedulesQuery.error}
            onRetry={() => schedulesQuery.refetch()}
            onCreate={() => setScheduleSheet({ mode: "create" })}
            onEdit={(s) => setScheduleSheet({ mode: "edit", schedule: s })}
          />
          </>
        )}
        {homeTab !== "novel" && (
          <p className="mt-10 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.home.footerNote}
          </p>
        )}
        {homeTab === "novel" && (
          <NovelListSection
            go={go}
            hasCharacters={chunkLoad?.totalCharacters == null ? null : chunkLoad.totalCharacters > 0}
          />
        )}
        {globalSettingsAndLogs}
        <LastReadNovelFooter go={go} />
        {sheets}
      </main>
    );
  }
  const { characters, groups, categories } = home.data;

  // グループ一覧は更新された順（最終発言時刻の降順。自動生成分も含む）に並べ、
  // 10件ごとにページ分けする。個人一覧は50人ごと。
  // お気に入り: お気に入りのグループは常に前に並び、
  // お気に入り同士の中では従来通り最終活動順に従う。
  const sortedGroups = [...groups].sort((a, b) => {
    if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1;
    return b.last_activity_at !== a.last_activity_at
      ? b.last_activity_at.localeCompare(a.last_activity_at)
      : a.id - b.id;
  });
  // 「お気に入りのみ表示」が ON の間はお気に入りのグループだけに絞る
  // （並び順は従来どおり。OFF では全件表示に戻る）。
  const visibleGroups = groupFavoritesOnly ? sortedGroups.filter((g) => g.is_favorite) : sortedGroups;
  const groupPageCount = Math.max(1, Math.ceil(visibleGroups.length / GROUP_PAGE_SIZE));
  const safeGroupPage = Math.min(groupPage, groupPageCount - 1);
  const pageGroups = visibleGroups.slice(safeGroupPage * GROUP_PAGE_SIZE, safeGroupPage * GROUP_PAGE_SIZE + GROUP_PAGE_SIZE);

  // カテゴリ絞り込み＋並び替えを適用した表示用リスト（階層対応 ）。
  // カテゴリは複数設定できるため、絞り込みは「そのカテゴリ（子孫カテゴリを含む）に
  // 属するか」で判定する（charMatchesCategory）。親カテゴリを選ぶと、その子・孫
  // カテゴリのキャラも表示される。「未分類」はカテゴリが1つも無いキャラ。
  // 並び替えがカテゴリ順の時は、絞り込み後のキャラを一番子のカテゴリごとの
  // 区画にまとめる（下の displayedOccurrences）。
  // グループ作成のキャラ選択はこの一覧設定とは独立（シート内でカテゴリ絞り込みを持ち、
  // 並びは常に五十音順）。
  // 名前検索はこれらと重ねて適用する: 表示名に入力文字列を含むキャラだけに
  // 絞り、入力が空なら全員が対象になる。照合はひらがなとカタカナを区別しない
  // （検索語と表示名の両方を normalizeKanaForSearch でそろえる）。
  const searchNeedle = normalizeKanaForSearch(searchQuery.trim());
  const filteredCharacters = characters.filter(
    (c) =>
      (!charFavoritesOnly || c.is_favorite) &&
      charMatchesFilter(c, categories, categoryFilter) &&
      (searchNeedle === "" || normalizeKanaForSearch(c.display_name).includes(searchNeedle)),
  );
  // カテゴリ順は区画付きの出現列にする。
  // 複数カテゴリのキャラは各カテゴリの区画に現れるため、表示件数は
  // 人数より多くなることがある。逐次表示のサーバ側と同じ規則
  // （character-list.ts）で、単位を連結した列と一致する。
  const displayedOccurrences =
    sort === "category"
      ? categoryOccurrencesBy(
          filteredCharacters,
          categories.map((c) => ({ id: c.id, parentId: c.parent_id ?? null })),
        )
      : sortCharactersBy(filteredCharacters, sort).map((item) => ({
          item,
          sectionId: null as number | null,
        }));
  // 50人/ページのページ分け。検索・カテゴリ
  // 絞り込み・並び替えを適用した後の列に対して分ける。カテゴリ順では
  // 出現列に対して分けるため、区画がページを跨ぐことがある（次の
  // ページの先頭でも区画見出しを出す）。100件以下ではページ送り自体を
  // 出さない（PageNav が1ページの時は何も出さない）。
  const charPageCount = Math.max(1, Math.ceil(displayedOccurrences.length / CHAR_PAGE_SIZE));
  const safeCharPage = Math.min(charPage, charPageCount - 1);
  const pageOccurrences = displayedOccurrences.slice(
    safeCharPage * CHAR_PAGE_SIZE,
    safeCharPage * CHAR_PAGE_SIZE + CHAR_PAGE_SIZE,
  );

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-10">
      {tabBar}
      {importBanners}
      <NovelCompletionNotices go={go} />
      <ImportApprovalCell />
        <ReviewApprovalCells />
      <CharacterCreateCells />
      {homeTab === "personal" && (
      <section aria-label={T.home.charactersSectionAria}>
        {personalControls(false, categories, characters.length > 0)}
        {favoriteErrorBlock}

        {characters.length === 0 ? (
          <div className="mt-4 rounded-3xl p-5" style={{ background: "var(--surface)" }}>
            <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.home.noCharacters}
            </p>
            <div className="mt-4 flex flex-col gap-2">
              {/* キャラが居ない時は、まず「キャラクターを追加」（行き先は
                  見出しの「追加」と同じ）を大きく青く強調し、アバター管理
                  からの一括取り込みは通常色でその下に置く。 */}
              <button
                type="button"
                onClick={() => go({ kind: "character-add" })}
                className="rounded-full px-4 py-4 text-lg font-bold text-white"
                style={{ background: "var(--accent-bg)" }}
              >
                {T.home.addCharacterFull}
              </button>
              <>
              <button
                type="button"
                onClick={() => importKick.mutate()}
                disabled={!settingsAvatarToolAvailable || importKick.isPending || importStatus.data?.state === "running"}
                className="rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {settingsAvatarToolAvailable && importStatus.data?.state === "running" ? T.importStatus.running : T.home.bulkImport}
              </button>
              {!settingsAvatarToolAvailable && (
                <p className="text-xs" style={{ color: "var(--dim)" }}>{T.home.avatarToolRequired}</p>
              )}
              {settingsAvatarToolAvailable && importStatus.data?.state === "running" && (
                <p className="text-xs" style={{ color: "var(--dim)" }}>{T.importStatus.runningNote}</p>
              )}
              {/* 結果表示は閉じたらどの画面でも再表示しない。バナーの
                  表示期限（10分）を過ぎてもここには残るため、ここでも
                  閉じられるようにする。 */}
              {!importStatus.data?.dismissed && importStatus.data?.state === "done" && importStatus.data.note && importStatus.data.finished_at && (
                <div className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 text-xs" style={{ color: "var(--dim)" }}>{T.importStatus.doneNote(importStatus.data.note)}</p>
                  <button type="button" onClick={() => { const finishedAt = importStatus.data?.finished_at; if (finishedAt) dismissImport.mutate(finishedAt); }} aria-label={T.importStatus.dismissAria} className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>
                    ×
                  </button>
                </div>
              )}
              {!importStatus.data?.dismissed && importStatus.data?.state === "failed" && importStatus.data.finished_at && (
                <div className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 text-xs" style={{ color: "var(--danger)" }}>{T.importStatus.failedNote(importStatus.data.note)}</p>
                  <button type="button" onClick={() => { const finishedAt = importStatus.data?.finished_at; if (finishedAt) dismissImport.mutate(finishedAt); }} aria-label={T.importStatus.dismissAria} className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>
                    ×
                  </button>
                </div>
              )}
              {importKick.isSuccess && importStatus.data?.state !== "running" && !importStatus.data?.note && (
                <p className="text-xs" style={{ color: "var(--dim)" }}>{T.home.importStarted}</p>
              )}
              </>
            </div>
          </div>
        ) : filteredCharacters.length === 0 ? (
          <p className="mt-4 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
            {searchNeedle !== ""
              ? T.home.searchEmpty
              : charFavoritesOnly && !characters.some((c) => c.is_favorite)
                ? T.home.favoritesOnlyEmptyCharacters
                : T.home.categoryFilterEmpty}
          </p>
        ) : (
          <>
            {/* そのページの先頭10件の画像は優先的に読み込み、それ以外は遅延読み込み。 */}
            {renderCharacterList(pageOccurrences, categories, sort === "category")}
            <PageNav page={safeCharPage} pageCount={charPageCount} total={displayedOccurrences.length} onChange={changeCharPage} />
          </>
        )}
      </section>
      )}

      {homeTab === "group" && (
      <>
      <section aria-label={T.home.groupsSectionAria}>
        {groupControls({ disabled: false, showFavorites: groups.length > 0, createDisabled: characters.length < 1 })}
        {favoriteErrorBlock}
        {groups.length === 0 ? (
          <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
            {T.home.noGroups}
          </p>
        ) : (
          <>
          {deleteGroupError && (
            <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger)" }}>{deleteGroupError}</p>
          )}
          {visibleGroups.length === 0 ? (
            <p className="mt-3 rounded-3xl p-5 text-sm" style={{ background: "var(--surface)", color: "var(--dim)" }}>
              {T.home.favoritesOnlyEmpty}
            </p>
          ) : (
          <>
          <div className="mt-3 flex flex-col gap-3">
            {pageGroups.map((g) => renderGroupRow(g))}
          </div>
          <PageNav page={safeGroupPage} pageCount={groupPageCount} total={visibleGroups.length} onChange={changeGroupPage} />
          </>
          )}
          </>
        )}
      </section>

      <SchedulingSection
        data={schedulesQuery.data}
        isPending={schedulesQuery.isPending}
        isError={!!schedulesQuery.error}
        onRetry={() => schedulesQuery.refetch()}
        onCreate={() => setScheduleSheet({ mode: "create" })}
        onEdit={(s) => setScheduleSheet({ mode: "edit", schedule: s })}
      />
      </>
      )}

      {/* 返信の仕組みの説明文は小説タブでは出さない（小説タブの一番上にこの説明は不要）。 */}
      {homeTab !== "novel" && (
        <p className="mt-10 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.home.footerNote}
        </p>
      )}

      {homeTab === "novel" && <NovelListSection go={go} hasCharacters={characters.length > 0} />}

      {globalSettingsAndLogs}
      <LastReadNovelFooter go={go} />
      {sheets}
    </main>
  );
}
