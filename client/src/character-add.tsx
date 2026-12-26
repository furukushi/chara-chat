import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey, elapsedSecondsSince, extractProfileImageUrl, errMsg, formatElapsed, scrollToPageTop, useImportStatus, FIELDS } from "./shared";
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
 * 入力）と、折りたたみの「取り込んで作成」（書き出しJSONと、
 * アバター管理からの一括取り込み）。一括取り込みは個人タブの
 * 「その他」には置かず、この展開の中だけに置く（キャラが居ない
 * 時の一覧のボタンは従来通り）。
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

/**
 * アバター管理からの一括取り込みの導線。「取り込んで作成」の展開の
 * 一番下に置く（以前は個人タブの「その他」にあった）。
 * 連携に ON/OFF は無く、連携先が設定されていれば押した時に
 * 取り込める。連携先が未設定の環境ではグレーアウトして出し、
 * 理由は「アバター管理ツールが必要です」にする
 * （カテゴリ反映の導線と同じ形）。
 */
function BulkImportSection() {
  const { importKick, importStatus, dismissImport, now: importNow } = useImportStatus();
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  // 未取得の間は有る側に倒し、取得後にグレーアウトへ切り替わる
  // ちらつきを避ける（一覧・全体設定と同じ扱い）。
  const avatarToolAvailable = globalSettings.data?.avatar_tool_available ?? true;
  const importRunning = importStatus.data?.state === "running";
  return (
    <div className="mt-5 border-t pt-4" style={{ borderColor: "var(--border)" }}>
      <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.home.bulkImportDesc}</p>
      <button
        type="button"
        onClick={() => importKick.mutate()}
        disabled={!avatarToolAvailable || importKick.isPending || importRunning}
        className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
      >
        {avatarToolAvailable && importRunning ? T.importStatus.running : T.home.bulkImport}
      </button>
      {!avatarToolAvailable && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
          {T.home.bulkImportToolRequired}
        </p>
      )}
      {importRunning && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }} role="status">
          {T.importStatus.runningBanner(
            importStatus.data?.started_at
              ? formatElapsed(elapsedSecondsSince(importStatus.data.started_at, importNow))
              : "",
          )} {T.importStatus.runningNote}
        </p>
      )}
      {/* 結果表示は閉じたらどの画面でも再表示しない（一覧のバナーで
          閉じた結果がここに出直すことはない）。ここでも閉じられる。 */}
      {!importStatus.data?.dismissed && importStatus.data?.state === "done" && importStatus.data.finished_at && (
        <div className="mt-2 flex items-start gap-2">
          <p className="min-w-0 flex-1 text-xs" style={{ color: "var(--dim)" }} role="status">{T.importStatus.doneBanner(importStatus.data.note)}</p>
          <button type="button" onClick={() => { const finishedAt = importStatus.data?.finished_at; if (finishedAt) dismissImport.mutate(finishedAt); }} aria-label={T.importStatus.dismissAria} className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>
            ×
          </button>
        </div>
      )}
      {!importStatus.data?.dismissed && importStatus.data?.state === "failed" && importStatus.data.finished_at && (
        <div className="mt-2 flex items-start gap-2">
          <p className="min-w-0 flex-1 text-xs" style={{ color: "var(--danger)" }} role="alert">{T.importStatus.failedBanner(importStatus.data.note)}</p>
          <button type="button" onClick={() => { const finishedAt = importStatus.data?.finished_at; if (finishedAt) dismissImport.mutate(finishedAt); }} aria-label={T.importStatus.dismissAria} className="shrink-0 text-xs font-bold" style={{ color: "var(--dim)" }}>
            ×
          </button>
        </div>
      )}
      {importKick.isSuccess && importStatus.data?.state !== "running" && importStatus.data?.state !== "done" && importStatus.data?.state !== "failed" && (
        <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.home.importStartedShort}</p>
      )}
    </div>
  );
}

export function CharacterAddView({
  back,
  initialMode,
}: {
  back: () => void;
  /** 作成画面を指定して来た時は、その画面を空の入力で直接開く。 */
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
  // 画面は控えの読み戻しを待たず即表示する。控えが届くまでは空の
  // 入力で出し、届いたら利用者がまだ触っていない区分だけ復帰した
  // 入力へ差し替える（入力を始めた区分はその入力を優先し、控えの
  // 他の区分と合わせて保存し直す）。読み戻しが終わるまでは保存
  // しないため、空の初期状態で控えを上書きすることはない。
  const [draft, setDraft] = useState<CharacterInputDraft>(() => emptyCharacterInputDraft());
  const [draftLoaded, setDraftLoaded] = useState(false);
  const draftLoadedRef = useRef(false);
  // 控えが届く前に利用者が入力を始めた区分。
  const touchedSectionsRef = useRef<Set<InputDraftSection>>(new Set());
  // 表示中の画面。控えに残っていた画面へ直接戻らず、開いた時は
  // 常に作成方法の選択画面から始める（復帰した入力は選んだ先で出す）。
  const [mode, setMode] = useState<CharacterInputDraftMode>(initialMode ?? "menu");
  // 作成直後に出す「続けて作成」の案内。自動は受付直後、手動は
  // 登録直後に出し、続けて作成では同じ作成画面の空入力へ戻る。
  const [continuePrompt, setContinuePrompt] = useState<{
    name: string;
    mode: "auto" | "manual";
  } | null>(null);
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
  const draftRef = useRef<CharacterInputDraft>(draft);
  draftRef.current = draft;
  // 最後に保存できた控えの文字列。読み戻し前は null で、その間は
  // 保存しない（空の初期状態で控えを上書きしないため）。
  const lastSavedRef = useRef<string | null>(null);
  const saveSeqRef = useRef(0);
  // 控えの保存は直列化する。画像を含む大きな控えの保存が、作成完了で
  // 消す保存より後に届くと、済んだ入力が復帰してしまうため、保存は
  // 依頼順に1件ずつ送り、最後の依頼が必ず最後に届くようにする。
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const queuedDraftJsonRef = useRef<string | null>(null);
  // 自動作成の送信中は控えを保存しない。受付確定時にサーバ側でも
  // 控えの自動作成分を消すため、送信中に古い入力を保存し直すと
  // 消した控えが戻ってしまう（画面を離れる時の保存も含む）。
  const autoSubmittingRef = useRef(false);

  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (draftLoadedRef.current) return;
    let cancelled = false;
    setDraftLoadError(false);
    api
      .getCharacterInputDraft({})
      .then((data) => {
        if (cancelled || draftLoadedRef.current) return;
        draftLoadedRef.current = true;
        const parsed = parseCharacterInputDraft(data.draft_json);
        lastSavedRef.current = data.draft_json;
        // 作成画面を指定して来た時は、その区分の入力を空にして開く
        // （控えに残っていた入力は出さない）。
        if (initialMode) {
          const empty = emptyCharacterInputDraft();
          if (initialMode === "auto") parsed.auto = empty.auto;
          else parsed.manual = empty.manual;
        }
        // 控えが届く前に入力を始めた区分は、その入力を優先する。
        const cur = draftRef.current;
        const touched = touchedSectionsRef.current;
        const merged: CharacterInputDraft = {
          mode: cur.mode,
          auto: touched.has("auto") ? cur.auto : parsed.auto,
          manual: touched.has("manual") ? cur.manual : parsed.manual,
          importJson: touched.has("importJson") ? cur.importJson : parsed.importJson,
        };
        setDraft(merged);
        draftRef.current = merged;
        setRestoredSections({
          auto: !touched.has("auto") && initialMode !== "auto" && autoCreateDraftHasContent(parsed.auto),
          manual: !touched.has("manual") && initialMode !== "manual" && manualCreateDraftHasContent(parsed.manual),
          importJson: !touched.has("importJson") && parsed.importJson.trim() !== "",
        });
        // 表示中のフォームへ復帰した入力を反映するため、その区分の
        // フォームだけ作り直す（触っていない区分なので入力は失われない）。
        if (
          (modeRef.current === "auto" && !touched.has("auto") && autoCreateDraftHasContent(parsed.auto)) ||
          (modeRef.current === "manual" && !touched.has("manual") && manualCreateDraftHasContent(parsed.manual))
        ) {
          setFormResetSeq((seq) => seq + 1);
        }
        setDraftLoaded(true);
        // 取り込みJSONが復帰していても、最初の画面では開かない
        // （「取り込んで作成」を開いた中で出す）。
      })
      .catch(() => {
        if (!cancelled) setDraftLoadError(true);
      });
    return () => {
      cancelled = true;
    };
    // initialMode は開いた時点で固定（再読み込みのたびに同じ扱い）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftLoadSeq]);

  const draftJson = useMemo(() => serializeCharacterInputDraft(draft), [draft]);
  const draftJsonRef = useRef("");
  draftJsonRef.current = draftJson;

  const saveNow = useCallback((json: string) => {
    if (lastSavedRef.current === null) return;
    if (queuedDraftJsonRef.current === json) return;
    // 保存待ちが無い時に限って、保存済みと同じ内容は送らない。
    // 保存待ちがある場合は、保存済みと同じ内容へ戻す依頼でも
    // 順番通りに送らないと、保存待ちの古い内容が最後に残る。
    if (queuedDraftJsonRef.current === null && lastSavedRef.current === json) return;
    queuedDraftJsonRef.current = json;
    const seq = ++saveSeqRef.current;
    saveQueueRef.current = saveQueueRef.current.then(async () => {
      try {
        await api.saveCharacterInputDraft({ draft_json: json });
        lastSavedRef.current = json;
        if (saveSeqRef.current === seq) queuedDraftJsonRef.current = null;
      } catch {
        // 保存できなくても入力は続けられる。次の入力・画面を離れる
        // 時点で改めて保存を試みる。
        if (saveSeqRef.current === seq) queuedDraftJsonRef.current = null;
      }
    });
  }, []);

  // 入力が変わったら少し待ってから保存する（打鍵のたびに送らない）。
  // 自動作成の送信中は保存しない（送信前の入力を保存し直して、
  // 受付時に消えた控えを戻さないため）。
  useEffect(() => {
    if (draftJson === lastSavedRef.current) return;
    const timer = window.setTimeout(() => {
      if (!autoSubmittingRef.current) saveNow(draftJsonRef.current);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [draft, draftJson, saveNow]);

  // アプリを離れる時（画面が隠れる・ページが閉じる）と、このページを
  // 離れる時は、待ち時間なしでその時点の入力を保存する。
  useEffect(() => {
    // 自動作成の送信中は保存しない（同上。送信が確定すれば控えは
    // サーバ側と完了処理で消え、失敗すれば入力は画面に残る）。
    const flush = () => {
      if (!autoSubmittingRef.current) saveNow(draftJsonRef.current);
    };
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
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);
  const onAutoInput = useCallback(
    (auto: AutoCreateDraftInput) => {
      // 控えが届く前に入力が入ったら、その区分は利用者の入力を優先する
      // （フォームを開いた直後の空の通知では触ったことにしない）。
      if (!draftLoadedRef.current && autoCreateDraftHasContent(auto)) {
        touchedSectionsRef.current.add("auto");
      }
      patchDraft({ auto });
      // 復帰した入力を全て消したら、その後の新しい入力に復帰の
      // 表示を出さない。
      if (!autoCreateDraftHasContent(auto)) {
        setRestoredSections((prev) => (prev.auto ? { ...prev, auto: false } : prev));
      }
    },
    [patchDraft],
  );
  const onAutoSubmittingChange = useCallback((submitting: boolean) => {
    autoSubmittingRef.current = submitting;
  }, []);
  const onManualInput = useCallback(
    (manual: ManualCreateInput) => {
      if (!draftLoadedRef.current && manualCreateDraftHasContent(manual)) {
        touchedSectionsRef.current.add("manual");
      }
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
    const next = { ...draftRef.current, ...patch };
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
      setDone(
        r.status === "added"
          ? T.importSheet.addedNotice(r.display_name)
          : r.status === "pending"
            ? T.importSheet.pendingNotice(r.display_name)
            : T.importSheet.unchangedNotice(r.display_name),
      );
      // 貼り付けたJSONを取り込んだ時だけ、その入力を控えから消す
      // （ファイル取り込みでは入力欄の内容に触れない）。
      if (text === draftRef.current.importJson) {
        clearDraftSection({ importJson: "" });
        setRestoredSections((prev) => ({ ...prev, importJson: false }));
      }
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["pendingImports"] });
    },
    onError: (e) => setError(errMsg(e, T.importSheet.importFailed)),
  });
  // ファイル取り込み: 選んだ .json ファイル（複数選択可。書き出しJSONは
  // 1ファイル1キャラが前提）を順に読み取り、貼り付けと同じ取り込み処理
  // （importCharacter）へそのまま渡す。1件の失敗で全体は止めず、失敗した
  // キャラ名（分からなければファイル名）を集めて結果に表示する。
  // 念のため、配列や profiles 配列を持つ一括形式のファイルも1人分ずつ
  // 取り込む。
  const importFromFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setError("");
    setDone("");
    setFileBusy(true);
    let added = 0;
    let pendingCount = 0;
    let unchanged = 0;
    let attempted = 0;
    let lastResult: { display_name: string; status: "added" | "pending" | "unchanged" } | null = null;
    let firstError: unknown = null;
    const failedNames: string[] = [];
    for (const file of files) {
      let text: string;
      try {
        text = await file.text();
      } catch {
        attempted += 1;
        failedNames.push(file.name);
        firstError ??= new Error(T.importSheet.fileReadFailed);
        continue;
      }
      if (!text.trim()) {
        attempted += 1;
        failedNames.push(file.name);
        firstError ??= new Error(T.importSheet.fileNoCharacters);
        continue;
      }
      // 1ファイル1キャラが前提。配列・profiles 形式なら中身を1人分ずつに
      // 分け、それ以外（JSONとして読めない場合も含む）はファイル全体を
      // 1件としてサーバ側の検証に委ねる。
      let entries: unknown[] = [text];
      try {
        const parsed = JSON.parse(text) as unknown;
        if (Array.isArray(parsed)) {
          entries = parsed;
        } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { profiles?: unknown }).profiles)) {
          entries = (parsed as { profiles: unknown[] }).profiles;
        }
      } catch {
        // そのまま1件として渡す。
      }
      if (entries.length === 0) {
        attempted += 1;
        failedNames.push(file.name);
        firstError ??= new Error(T.importSheet.fileNoCharacters);
        continue;
      }
      for (const entry of entries) {
        attempted += 1;
        const entryText = typeof entry === "string" ? entry : JSON.stringify(entry);
        try {
          const r = await api.importCharacter({ json: entryText, image_url: extractProfileImageUrl(entryText) });
          if (r.status === "added") added += 1;
          else if (r.status === "pending") pendingCount += 1;
          else unchanged += 1;
          lastResult = r;
        } catch (e) {
          firstError ??= e;
          const nm = entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
            ? ((entry as { name: string }).name)
            : "";
          failedNames.push(nm || file.name);
        }
      }
    }
    setFileBusy(false);
    queryClient.invalidateQueries({ queryKey: ["home"] });
    queryClient.invalidateQueries({ queryKey: ["pendingImports"] });
    if (attempted === 1 && failedNames.length === 0 && lastResult) {
      setDone(
        lastResult.status === "added"
          ? T.importSheet.addedNotice(lastResult.display_name)
          : lastResult.status === "pending"
            ? T.importSheet.pendingNotice(lastResult.display_name)
            : T.importSheet.unchangedNotice(lastResult.display_name),
      );
    } else if (attempted === 1 && failedNames.length === 1) {
      setError(errMsg(firstError, T.importSheet.importFailed));
    } else if (failedNames.length > 0) {
      setError(T.importSheet.multiPartial(added, pendingCount, unchanged, failedNames));
    } else {
      setDone(T.importSheet.multiDone(added, pendingCount, unchanged));
    }
  };

  // 控えの読み戻し中・失敗時の小さな表示。画面自体は即表示し、
  // 読み戻しが終わるまでは保存しない（控えを空で上書きしないため）。
  // 失敗した時は再読み込みで読み直せる。本文の先頭に置くと表示・
  // 消滅のたびに画面が押し下がるため、画面最下部に固定して出す。
  const draftStatus = !draftLoaded && (
    <div
      className="fixed inset-x-0 bottom-0 z-40 px-4"
      style={{ paddingBottom: "calc(0.75rem + var(--host-footer-bottom, 0px))" }}
      role="status"
    >
      <div
        className="mx-auto flex w-full max-w-2xl items-center gap-2 rounded-2xl px-3 py-2.5 shadow-lg"
        style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}
      >
        <p className="min-w-0 flex-1 text-sm" style={{ color: draftLoadError ? "var(--danger)" : "var(--dim)" }}>
          {draftLoadError ? T.importSheet.draftLoadFailed : T.importSheet.draftLoading}
        </p>
        {draftLoadError && (
          <button
            type="button"
            onClick={() => setDraftLoadSeq((seq) => seq + 1)}
            className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
            style={{ background: "var(--surface)", color: "var(--text)" }}
          >
            {T.common.reload}
          </button>
        )}
      </div>
    </div>
  );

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
          {draftStatus}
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
                setContinuePrompt({ name, mode: "manual" });
              }}
            />
          </section>
        </CreatePageShell>
        {discardConfirm}
        {continuePrompt?.mode === "manual" && (
          <RegisteredSheet
            name={continuePrompt.name}
            onContinue={() => setContinuePrompt(null)}
            onClose={() => {
              setContinuePrompt(null);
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
          {draftStatus}
          {restoredBanner("auto")}
          <section>
            <p className="mb-4 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {T.characterAutoCreate.intro}
            </p>
            <CharacterAutoCreateForm
              key={`auto-${formResetSeq}`}
              initial={draft.auto}
              onInputChange={onAutoInput}
              onSubmittingChange={onAutoSubmittingChange}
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
                // 受付が確定したので、控えを消す保存は送信中でも通す
                // （フォーム側の送信中解除はこの後に来る）。
                autoSubmittingRef.current = false;
                clearDraftSection({ mode: "auto", auto: emptyCharacterInputDraft().auto });
                setRestoredSections((prev) => ({ ...prev, auto: false }));
                setFormResetSeq((seq) => seq + 1);
                void queryClient.invalidateQueries({ queryKey: ["characterCreateDrafts"] });
                // 承認後ではなく、受付直後に次の作成を促す。
                setContinuePrompt({ name: input.name, mode: "auto" });
              }}
            />
          </section>
        </CreatePageShell>
        {discardConfirm}
        {continuePrompt?.mode === "auto" && (
          <RegisteredSheet
            name={continuePrompt.name}
            title={T.characterAutoCreate.submittedTitle(continuePrompt.name)}
            onContinue={() => setContinuePrompt(null)}
            onClose={() => {
              setContinuePrompt(null);
              back();
            }}
          />
        )}
      </>
    );
  }
  return (
    <>
      <CreatePageShell title={T.importSheet.title} leftLabel={T.common.back} onLeft={back}>
        {draftStatus}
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
                if (!draftLoadedRef.current && e.target.value.trim() !== "") {
                  touchedSectionsRef.current.add("importJson");
                }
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
              multiple
              className="hidden"
              aria-label={T.importSheet.fileButton}
              onChange={(e) => {
                const files = e.target.files ? Array.from(e.target.files) : [];
                e.target.value = "";
                if (files.length > 0) void importFromFiles(files);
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
            <BulkImportSection />
          </CollapsibleFrame>
        </section>
      </CreatePageShell>
      {discardConfirm}
    </>
  );
}
