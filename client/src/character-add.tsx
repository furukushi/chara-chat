import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { extractProfileImageUrl, errMsg, scrollToPageTop, FIELDS } from "./shared";
import { ConfirmSheet, CreatePageShell } from "./sheets";
import { CollapsibleFrame } from "./widgets";
import { CharacterCreateForm } from "./settings-form";
import type { ManualCreateInput } from "./settings-form";
import { CharacterAutoCreateForm, RegisteredSheet } from "./character-auto-form";
import type { AutoCreateDraftInput } from "./character-auto-form";
import {
  autoCreateDraftHasContent,
  emptyCharacterInputDraft,
  manualCreateDraftHasContent,
  parseCharacterInputDraft,
  serializeCharacterInputDraft,
} from "./character-input-draft";
import type { CharacterInputDraft, CharacterInputDraftMode } from "./character-input-draft";

/**
 * キャラクターを追加するページ。小説の新規作成画面と同じく
 * ウィンドウではなく一画面に広げて表示する。
 * 入り口は「自動で作成する」（名前・説明・任意の画像から Muse が
 * 設定を作り、確認待ちを経て登録）「手動で作成する」（項目を自分で
 * 入力）と、折りたたみの「取り込んで作成」（書き出しJSON）。
 * 自動を優先して使わせるため、ボタンを大きく青くする。
 * カテゴリをアバター管理へ反映する導線はカテゴリ管理ウィンドウへ
 * 移したため、ここには置かない。
 *
 * 入力途中の内容（自動作成／手動作成の全項目・取り込みJSON）は
 * 控えとしてサーバへ保存し、入力中にアプリを離れて再読み込み
 * されても復帰する。次にこのページを開いた時はまず作成方法の
 * 選択画面を出し、復帰した入力とその表示は自動／手動を選んだ
 * 先の画面（取り込みJSONは「取り込んで作成」を開いた中）で出す。
 * 作成・取り込みが完了した分は控えから消し、復帰した入力は
 * その表示からまとめて消せる。
 */
/** 入力途中の控えの区分。復帰の表示・入力を消す操作は区分ごとに
 * 独立させ、自動の復帰が手動の画面に出る（逆も）ことはない。 */
type InputDraftSection = "auto" | "manual" | "importJson";

export function CharacterAddView({
  back,
  initialMode,
}: {
  back: () => void;
  /** 登録完了ウィンドウの「続けて作成」から来た時は、その作成画面を
   * 空の入力で直接開く。 */
  initialMode?: "auto" | "manual";
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [fileBusy, setFileBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ---- 入力途中の控え
  // 開いた時に一度だけ読み戻す。クエリのキャッシュを使うと、一覧へ
  // 戻って開き直した時に前回読み戻した古い控えが出てしまうため、
  // キャッシュを介さず直接取得する。表示中の再取得はしない
  // （入力中の内容を上書きしないため）。
  const [draftLoadError, setDraftLoadError] = useState(false);
  const [draftLoadSeq, setDraftLoadSeq] = useState(0);
  const [draft, setDraft] = useState<CharacterInputDraft | null>(null);
  // 表示中の画面。控えに残っていた画面へ直接戻らず、開いた時は
  // 常に作成方法の選択画面から始める（復帰した入力は選んだ先で出す）。
  const [mode, setMode] = useState<CharacterInputDraftMode>(initialMode ?? "menu");
  const [registeredName, setRegisteredName] = useState<string | null>(null);
  // 読み戻した時点で内容があった入力の区分。復帰の表示は、その区分の
  // 画面を開いた時だけ出す。
  const [restoredSections, setRestoredSections] = useState({
    auto: false,
    manual: false,
    importJson: false,
  });
  const [importOpen, setImportOpen] = useState(false);
  const [discardSection, setDiscardSection] = useState<InputDraftSection | null>(null);
  // 入力を消した時に自動／手動フォームを作り直すための連番
  // （フォーム内の入力状態も空に戻すため）。
  const [formResetSeq, setFormResetSeq] = useState(0);
  const draftRef = useRef<CharacterInputDraft | null>(null);
  draftRef.current = draft;
  // 最後に保存できた控えの文字列。読み戻し前は null で、その間は
  // 保存しない（空の初期状態で控えを上書きしないため）。
  const lastSavedRef = useRef<string | null>(null);
  const saveSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setDraftLoadError(false);
    api
      .getCharacterInputDraft({})
      .then((data) => {
        if (cancelled || draftRef.current) return;
        const parsed = parseCharacterInputDraft(data.draft_json);
        lastSavedRef.current = data.draft_json;
        // 「続けて作成」から来た時は、その区分の入力を空にして開く
        // （控えに残っていた入力は出さない）。
        if (initialMode) {
          const empty = emptyCharacterInputDraft();
          if (initialMode === "auto") parsed.auto = empty.auto;
          else parsed.manual = empty.manual;
          parsed.mode = initialMode;
        }
        setDraft(parsed);
        setRestoredSections({
          auto: initialMode !== "auto" && autoCreateDraftHasContent(parsed.auto),
          manual: initialMode !== "manual" && manualCreateDraftHasContent(parsed.manual),
          importJson: parsed.importJson.trim() !== "",
        });
        // 取り込みJSONが復帰していても、最初の画面では開かない
        // （「取り込んで作成」を開いた中で出す）。
      })
      .catch(() => {
        if (!cancelled) setDraftLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [draftLoadSeq]);

  const draftJson = useMemo(
    () => (draft ? serializeCharacterInputDraft(draft) : ""),
    [draft],
  );
  const draftJsonRef = useRef("");
  draftJsonRef.current = draftJson;

  const saveNow = useCallback((json: string) => {
    if (lastSavedRef.current === null || lastSavedRef.current === json) return;
    const seq = ++saveSeqRef.current;
    api
      .saveCharacterInputDraft({ draft_json: json })
      .then(() => {
        if (saveSeqRef.current === seq) lastSavedRef.current = json;
      })
      .catch(() => {
        // 保存できなくても入力は続けられる。次の入力・画面を離れる
        // 時点で改めて保存を試みる。
      });
  }, []);

  // 入力が変わったら少し待ってから保存する（打鍵のたびに送らない）。
  useEffect(() => {
    if (!draft || draftJson === lastSavedRef.current) return;
    const timer = window.setTimeout(() => saveNow(draftJsonRef.current), 500);
    return () => window.clearTimeout(timer);
  }, [draft, draftJson, saveNow]);

  // アプリを離れる時（画面が隠れる・ページが閉じる）と、このページを
  // 離れる時は、待ち時間なしでその時点の入力を保存する。
  useEffect(() => {
    const flush = () => saveNow(draftJsonRef.current);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [saveNow]);

  const patchDraft = useCallback((patch: Partial<CharacterInputDraft>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
  }, []);
  const onAutoInput = useCallback(
    (auto: AutoCreateDraftInput) => {
      patchDraft({ auto });
      // 復帰した入力を全て消したら、その後の新しい入力に復帰の
      // 表示を出さない。
      if (!autoCreateDraftHasContent(auto)) {
        setRestoredSections((prev) => (prev.auto ? { ...prev, auto: false } : prev));
      }
    },
    [patchDraft],
  );
  const onManualInput = useCallback(
    (manual: ManualCreateInput) => {
      patchDraft({ manual });
      if (!manualCreateDraftHasContent(manual)) {
        setRestoredSections((prev) => (prev.manual ? { ...prev, manual: false } : prev));
      }
    },
    [patchDraft],
  );
  const switchMode = (nextMode: CharacterInputDraftMode) => {
    setMode(nextMode);
    patchDraft({ mode: nextMode });
    scrollToPageTop();
  };
  // 作成・取り込みが完了した分を控えから消し、待ち時間なしで保存する
  // （直後にアプリを離れても、済んだ入力が復帰しないように）。
  const clearDraftSection = (patch: Partial<CharacterInputDraft>) => {
    const cur = draftRef.current;
    if (!cur) return;
    const next = { ...cur, ...patch };
    setDraft(next);
    // 直後に一覧へ戻ってこの画面が破棄されると、再描画前の古い
    // draftJsonRef で終了時の保存が走り、消した控えを上書きし得る。
    // 控えの現在値も同期的に進めておく。
    draftRef.current = next;
    draftJsonRef.current = serializeCharacterInputDraft(next);
    saveNow(draftJsonRef.current);
  };
  // 復帰した入力を消す操作は区分単体で扱う。その区分の入力だけを
  // 消し、他の区分（自動／手動／取り込みJSON）の入力は残す。
  const discardSectionInput = (section: InputDraftSection) => {
    setDiscardSection(null);
    setRestoredSections((prev) => ({ ...prev, [section]: false }));
    setError("");
    setDone("");
    const empty = emptyCharacterInputDraft();
    if (section === "auto") {
      clearDraftSection({ auto: empty.auto });
      setFormResetSeq((s) => s + 1);
    } else if (section === "manual") {
      clearDraftSection({ manual: empty.manual });
      setFormResetSeq((s) => s + 1);
    } else {
      clearDraftSection({ importJson: "" });
    }
  };

  const importChar = useMutation({
    mutationFn: async (text: string) => await api.importCharacter({ json: text, image_url: extractProfileImageUrl(text) }),
    onSuccess: (r, text) => {
      setDone(r.is_new ? T.importSheet.addedNotice(r.display_name) : T.importSheet.updatedNotice(r.display_name));
      // 貼り付けたJSONを取り込んだ時だけ、その入力を控えから消す
      // （ファイル取り込みでは入力欄の内容に触れない）。
      if (draftRef.current && text === draftRef.current.importJson) {
        clearDraftSection({ importJson: "" });
        setRestoredSections((prev) => ({ ...prev, importJson: false }));
      }
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setError(errMsg(e, T.importSheet.importFailed)),
  });
  // ファイル取り込み: 選んだ .json ファイルの内容を読み取り、貼り付けと
  // 同じ取り込み処理（importCharacter）へそのまま渡す。複数人分のJSON
  // （配列、または profiles 配列を持つ一括形式）が入ったファイルは、
  // 1人分ずつ同じ処理で順に取り込む。1件の失敗で全体は止めず、失敗した
  // キャラ名を集めて結果に表示する。
  const importFromFile = async (file: File) => {
    setError("");
    setDone("");
    let text: string;
    try {
      text = await file.text();
    } catch {
      setError(T.importSheet.fileReadFailed);
      return;
    }
    if (!text.trim()) {
      setError(T.importSheet.jsonRequired);
      return;
    }
    let entries: unknown[] | null = null;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) {
        entries = parsed;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { profiles?: unknown }).profiles)) {
        entries = (parsed as { profiles: unknown[] }).profiles;
      }
    } catch {
      // JSONとして読めない場合は単発フローへ渡し、サーバ側の検証エラーに委ねる。
    }
    if (!entries) {
      importChar.mutate(text);
      return;
    }
    if (entries.length === 0) {
      setError(T.importSheet.fileNoCharacters);
      return;
    }
    if (entries.length === 1) {
      importChar.mutate(typeof entries[0] === "string" ? (entries[0] as string) : JSON.stringify(entries[0]));
      return;
    }
    setFileBusy(true);
    let added = 0;
    let updated = 0;
    const failedNames: string[] = [];
    for (const entry of entries) {
      const entryText = typeof entry === "string" ? entry : JSON.stringify(entry);
      try {
        const r = await api.importCharacter({ json: entryText, image_url: extractProfileImageUrl(entryText) });
        if (r.is_new) added += 1;
        else updated += 1;
      } catch {
        const nm = entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
          ? ((entry as { name: string }).name)
          : "";
        failedNames.push(nm || "?");
      }
    }
    setFileBusy(false);
    queryClient.invalidateQueries({ queryKey: ["home"] });
    if (failedNames.length > 0) {
      setError(T.importSheet.multiPartial(added, updated, failedNames));
    } else {
      setDone(T.importSheet.multiDone(added, updated));
    }
  };

  // 控えを読み戻すまではフォームを出さない（空のフォームが一瞬出て
  // から復帰した入力に差し替わるのを避ける）。読み戻しに失敗した
  // 時も、控えを空で上書きしないよう再読み込みを促す。
  if (!draft) {
    return (
      <CreatePageShell title={T.importSheet.title} leftLabel={T.common.back} onLeft={back}>
        <section className="py-8 text-center">
          {draftLoadError ? (
            <>
              <p className="text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>
              <button
                type="button"
                onClick={() => setDraftLoadSeq((s) => s + 1)}
                className="mt-3 rounded-full px-5 py-2 font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.common.reload}
              </button>
            </>
          ) : (
            <p className="text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>
          )}
        </section>
      </CreatePageShell>
    );
  }

  const json = draft.importJson;
  // 復帰の表示は、復帰した入力がある区分の画面（自動／手動を選んだ
  // 先、「取り込んで作成」を開いた中）でだけ出す。最初の選択画面には
  // 出さない。
  const restoredBanner = (section: InputDraftSection, className = "") => {
    const hasContent =
      section === "auto"
        ? autoCreateDraftHasContent(draft.auto)
        : section === "manual"
          ? manualCreateDraftHasContent(draft.manual)
          : draft.importJson.trim() !== "";
    if (!restoredSections[section] || !hasContent) return null;
    return (
      <div
        className={`flex items-center gap-2 rounded-2xl px-3 py-2.5 ${className}`}
        style={{ background: "var(--accent-soft)", border: "1px solid var(--accent)" }}
      >
        <p className="min-w-0 flex-1 text-sm font-bold" style={{ color: "var(--accent)" }}>
          {T.importSheet.restoredNotice}
        </p>
        <button
          type="button"
          onClick={() => setDiscardSection(section)}
          className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--danger)" }}
        >
          {T.importSheet.discardInput}
        </button>
      </div>
    );
  };
  const discardConfirm = discardSection && (
    <ConfirmSheet
      title={T.importSheet.discardInputConfirmTitle}
      body={T.importSheet.discardInputConfirm(T.importSheet.discardInputSectionNames[discardSection])}
      confirmLabel={T.importSheet.discardInputDo}
      onConfirm={() => discardSectionInput(discardSection)}
      onCancel={() => setDiscardSection(null)}
    />
  );

  if (mode === "manual") {
    return (
      <>
        <CreatePageShell title={T.createCharacter.title} leftLabel={T.common.back} onLeft={() => switchMode("menu")}>
          {restoredBanner("manual")}
          <section>
            <CharacterCreateForm
              key={`manual-${formResetSeq}`}
              initialInput={draft.manual}
              onInputChange={onManualInput}
              onSaved={(name) => {
                clearDraftSection({ mode: "manual", manual: emptyCharacterInputDraft().manual });
                setRestoredSections((prev) => ({ ...prev, manual: false }));
                setFormResetSeq((seq) => seq + 1);
                setRegisteredName(name);
              }}
            />
          </section>
        </CreatePageShell>
        {discardConfirm}
        {registeredName !== null && (
          <RegisteredSheet
            name={registeredName}
            onContinue={() => setRegisteredName(null)}
            onClose={() => {
              setRegisteredName(null);
              back();
            }}
          />
        )}
      </>
    );
  }
  if (mode === "auto") {
    return (
      <>
        <CreatePageShell title={T.characterAutoCreate.title} leftLabel={T.common.back} onLeft={() => switchMode("menu")}>
          {restoredBanner("auto")}
          <section>
            <p className="mb-4 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.characterAutoCreate.intro}
            </p>
            <CharacterAutoCreateForm
              key={`auto-${formResetSeq}`}
              initial={draft.auto}
              onInputChange={onAutoInput}
              submitLabel={T.characterAutoCreate.submit}
              submittingLabel={T.characterAutoCreate.submitting}
              failLabel={T.characterAutoCreate.submitFailed}
              onSubmit={async (input) => {
                await api.submitCharacterAutoCreate({
                  name: input.name,
                  description: input.description,
                  ...(input.image
                    ? { image_base64: input.image.image_base64, image_mime: input.image.image_mime }
                    : {}),
                });
                clearDraftSection({ mode: "menu", auto: emptyCharacterInputDraft().auto });
                setRestoredSections((prev) => ({ ...prev, auto: false }));
                setMode("menu");
                void queryClient.invalidateQueries({ queryKey: ["characterCreateDrafts"] });
                back();
              }}
            />
          </section>
        </CreatePageShell>
        {discardConfirm}
      </>
    );
  }
  return (
    <>
      <CreatePageShell title={T.importSheet.title} leftLabel={T.common.back} onLeft={back}>
        <section>
          <button
            type="button"
            onClick={() => switchMode("auto")}
            className="w-full rounded-3xl px-4 py-5 text-center"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          >
            <span className="block text-lg font-bold">{T.importSheet.autoButton}</span>
            <span className="mt-1 block text-sm opacity-90">{T.importSheet.autoButtonNote}</span>
          </button>
          <button
            type="button"
            onClick={() => switchMode("manual")}
            className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.importSheet.manualButton}
          </button>
          <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.importSheet.manualButtonNote}
          </p>
        </section>
        <section>
          <CollapsibleFrame title={T.importSheet.importHeading} open={importOpen} onOpenChange={setImportOpen}>
            {restoredBanner("importJson", "mb-3")}
            <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.importSheet.description}
            </p>
            <label className="mt-3 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="import-json">
              {T.importSheet.jsonLabel}
            </label>
            <textarea
              id="import-json"
              {...FIELDS.importCharacter.json}
              value={json}
              onChange={(e) => {
                patchDraft({ importJson: e.target.value });
                if (!e.target.value.trim()) {
                  setRestoredSections((prev) => (prev.importJson ? { ...prev, importJson: false } : prev));
                }
                setError("");
                setDone("");
              }}
              rows={8}
              placeholder='{"format": "avatar-profile", ...}'
              className="mt-1 w-full rounded-2xl p-3 text-xs"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            />
            {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
            {done && <p className="mt-2 text-sm" style={{ color: "var(--gold)" }}>{done}</p>}
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              aria-label={T.importSheet.fileButton}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void importFromFile(f);
              }}
            />
            <button
              type="button"
              disabled={importChar.isPending || fileBusy}
              onClick={() => fileInputRef.current?.click()}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            >
              {fileBusy ? T.importSheet.fileImporting : T.importSheet.fileButton}
            </button>
            {/* JSONが空の間は押しても効果が無いため、グレーアウトして
                押せなくする。入力されると色が戻って押せるようになる。 */}
            <button
              type="button"
              disabled={!json.trim() || importChar.isPending || fileBusy}
              onClick={() => importChar.mutate(json)}
              className={`mt-4 w-full rounded-full px-4 py-2.5 font-bold ${json.trim() ? "disabled:opacity-50" : ""}`}
              style={
                json.trim()
                  ? { background: "var(--accent-bg)", color: "#fff" }
                  : { background: "var(--surface-alt)", color: "var(--dim)" }
              }
            >
              {T.importSheet.importButton}
            </button>
          </CollapsibleFrame>
        </section>
      </CreatePageShell>
      {discardConfirm}
    </>
  );
}
