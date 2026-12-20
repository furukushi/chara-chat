import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey, extractProfileImageUrl, errMsg, useCategoryPushStatus, FIELDS, formatElapsed, elapsedSecondsSince } from "./shared";
import { SheetHeader, useBackdropClose } from "./sheets";


/** 一時的なテキスト欄へ本文を入れて選択し、コピーコマンドで写す。
 * クリップボードAPIが使えない埋め込み表示向けの代替手段。 */
function copyTextBySelection(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.readOnly = true;
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

export function ImportSheet({ onClose, onCreateNew }: { onClose: () => void; onCreateNew: () => void }) {
  const backdropClose = useBackdropClose(onClose);
  const queryClient = useQueryClient();
  const [json, setJson] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [fileBusy, setFileBusy] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  const [promptError, setPromptError] = useState("");
  // コピーに失敗した時だけ本文を表示し、長押し等で手でコピーできる
  // ようにする（全文出力シートと同じフォールバック）。
  const [promptFallback, setPromptFallback] = useState<string | null>(null);
  // 生成用プロンプト（指示書＋形式説明）のコピー: 正本はサーバ側
  // （settings-guide.ts）にある。以前は押した時に取得してから
  // コピーしていたが、取得を待つ間にタップ操作の有効期限が切れ、
  // iOS ではクリップボード書き込みが拒否されて「コピーできません
  // でした」になっていた（2026-12-20 利用者報告）。シートを開いた
  // 時点で先に取得しておき、押した直後に手元の本文をコピーする。
  const generationPrompt = useQuery({
    queryKey: ["profile-generation-prompt"],
    queryFn: () => api.getProfileGenerationPrompt({}),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const copyGenerationPrompt = async () => {
    const text = generationPrompt.data?.prompt;
    if (!text) {
      // 取得に失敗していた場合は取り直す。コピーは取得後に改めて
      // 押してもらう（取得待ちを挟むと上記の理由で失敗するため）。
      setPromptCopied(false);
      setPromptError(T.importSheet.generationPromptLoadFailed);
      void generationPrompt.refetch();
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 埋め込み表示でクリップボードAPIが使えない環境向けに、
      // 選択＋コピーコマンドでも試す。
      if (!copyTextBySelection(text)) {
        setPromptCopied(false);
        setPromptFallback(text);
        setPromptError(T.importSheet.generationPromptFailed);
        return;
      }
    }
    setPromptError("");
    setPromptFallback(null);
    setPromptCopied(true);
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importChar = useMutation({
    mutationFn: async (text: string) => await api.importCharacter({ json: text, image_url: extractProfileImageUrl(text) }),
    onSuccess: (r) => {
      setDone(r.is_new ? T.importSheet.addedNotice(r.display_name) : T.importSheet.updatedNotice(r.display_name));
      setJson("");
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
  const { pushKick, pushStatus, now: pushNow } = useCategoryPushStatus();
  // アバター管理との連携（全体設定、既定 OFF。既存データのある環境では
  // サーバ側で ON が維持される）。OFF の時はカテゴリ反映の導線を出さない
  // （手動のJSON取り込みは従来どおり。一括取り込みは「その他」メニューへ
  // 移設済みで、そちらでも連携 OFF の時は隠れる）。
  const globalSettings = useQuery({
    queryKey: ["global-settings"],
    queryFn: () => api.getGlobalSettings({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const avatarLinkEnabled = globalSettings.data?.avatar_link_enabled ?? false;
  // アバター管理ツールが無い環境では連携は使えない。連携していない
  // 時はカテゴリ反映の導線を出さず、注記も出さない（2026-12-20
  // 利用者要望。「取り込む」の下に「アバター管理ツールが必要です」
  // だけ出ても何を指すか分からないため。全体設定の表示は従来通り）。
  const avatarToolAvailable = globalSettings.data?.avatar_tool_available ?? true;
  const avatarLinkUsable = avatarLinkEnabled && avatarToolAvailable;
  return (
    // 閉じる操作は右上の×と、シート外（オーバーレイ）のクリックのみ。
    // 下部の「閉じる」ボタンは置かない（2026-12-12 利用者要望）。
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.importSheet.title}
      {...backdropClose}
    >
      <div className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.importSheet.title} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.importSheet.description}
        </p>
        <button
          type="button"
          onClick={onCreateNew}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.importSheet.createNewButton}
        </button>
        <button
          type="button"
          disabled={generationPrompt.isPending}
          onClick={() => void copyGenerationPrompt()}
          className="mt-3 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
          style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
        >
          {T.importSheet.generationPromptButton}
        </button>
        <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.importSheet.generationPromptNote}
        </p>
        {promptCopied && <p className="mt-1 text-sm" style={{ color: "var(--gold)" }} role="status">{T.importSheet.generationPromptCopied}</p>}
        {promptError && <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>{promptError}</p>}
        {promptFallback !== null && (
          <textarea
            readOnly
            value={promptFallback}
            aria-label={T.importSheet.generationPromptTextAria}
            rows={8}
            className="mt-2 w-full rounded-2xl p-3 text-xs"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
            onFocus={(e) => e.target.select()}
          />
        )}
        <label className="mt-5 block border-t pt-4 text-sm font-bold" style={{ color: "var(--text)", borderColor: "var(--border)" }} htmlFor="import-json">
          {T.importSheet.jsonLabel}
        </label>
        <textarea
          id="import-json"
          {...FIELDS.importCharacter.json}
          value={json}
          onChange={(e) => { setJson(e.target.value); setError(""); setDone(""); }}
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
        <button
          type="button"
          disabled={importChar.isPending || fileBusy}
          onClick={() => {
            if (!json.trim()) { setError(T.importSheet.jsonRequired); return; }
            importChar.mutate(json);
          }}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
          style={{ background: "var(--accent)" }}
        >
          {T.importSheet.importButton}
        </button>
        {avatarLinkUsable && (
        <>
        <div className="mt-5 border-t pt-4" style={{ borderColor: "var(--border)" }}>
          <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{T.categoryPush.desc}</p>
          <button
            type="button"
            onClick={() => pushKick.mutate()}
            disabled={pushKick.isPending || pushStatus.data?.state === "running"}
            className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {pushStatus.data?.state === "running" ? T.categoryPush.running : T.categoryPush.button}
          </button>
          {pushStatus.data?.state === "running" && (
            <p className="mt-2 text-xs" style={{ color: "var(--dim)" }} role="status">
              {T.categoryPush.runningBanner(
                pushStatus.data.started_at
                  ? formatElapsed(elapsedSecondsSince(pushStatus.data.started_at, pushNow))
                  : "",
              )} {T.categoryPush.runningNote}
            </p>
          )}
          {pushStatus.data?.state === "done" && (
            <p className="mt-2 text-xs" style={{ color: "var(--dim)" }} role="status">{T.categoryPush.doneBanner(pushStatus.data.note)}</p>
          )}
          {pushStatus.data?.state === "failed" && (
            <p className="mt-2 text-xs" style={{ color: "var(--danger)" }} role="alert">{T.categoryPush.failedBanner(pushStatus.data.note)}</p>
          )}
          {pushKick.isSuccess && pushStatus.data?.state !== "running" && pushStatus.data?.state !== "done" && pushStatus.data?.state !== "failed" && (
            <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{T.categoryPush.started}</p>
          )}
        </div>
        </>
        )}
      </div>
    </div>
  );
}
