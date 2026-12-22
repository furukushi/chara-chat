import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { errMsg, FIELDS } from "./shared";
import { SheetHeader } from "./sheets";


// ------------------------------------------------------------------ image edit

const CROP_VIEW = 280;
const CROP_OUT = 512;

// ------------------------------------------------------------------ トリミング編集部品
//
// 画像のトリミング範囲の指定（ドラッグで位置調整＋拡大・縮小スライダー）の
// 共通部品。枠の大きさ（frameW × frameH）と出力サイズ（outW × outH）を
// 渡し、切り取り範囲の縦横比はその比で固定される。キャラ画像の変更
// （正方形）と小説の表紙設定（2:3）で共用する。保存ボタンは画面ごとに
// 置き場所が違うため親が持ち、切り取りの実行は ref（cropToBase64）
// 経由で親から呼ぶ。
export type ImageCropHandle = {
  /** 現在の範囲を outW×outH の JPEG に切り取って base64 を返す。失敗時は null。 */
  cropToBase64: () => string | null;
};

export function ImageCropEditor({
  img,
  frameW,
  frameH,
  outW,
  outH,
  quality = 0.9,
  ref,
}: {
  img: HTMLImageElement;
  frameW: number;
  frameH: number;
  outW: number;
  outH: number;
  quality?: number;
  ref?: Ref<ImageCropHandle>;
}) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const zoomId = useId();

  // 画像が差し替わったら、拡大率と位置を初期状態へ戻す。
  useEffect(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, [img]);

  const baseScale = Math.max(frameW / img.naturalWidth, frameH / img.naturalHeight);
  const scale = baseScale * zoom;
  // プレビューに実際に描く画像の表示サイズ（px）。枠より大きい実寸で描くことで、
  // ドラッグで枠外へ動かしても、元々はみ出していた部分がそのまま現れる。
  const dispW = img.naturalWidth * scale;
  const dispH = img.naturalHeight * scale;

  const clampOffset = (x: number, y: number, z: number) => {
    const s = Math.max(frameW / img.naturalWidth, frameH / img.naturalHeight) * z;
    const maxX = Math.max(0, (img.naturalWidth * s - frameW) / 2);
    const maxY = Math.max(0, (img.naturalHeight * s - frameH) / 2);
    return { x: Math.min(maxX, Math.max(-maxX, x)), y: Math.min(maxY, Math.max(-maxY, y)) };
  };

  useImperativeHandle(
    ref,
    () => ({
      cropToBase64: () => {
        const canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        const cx = canvas.getContext("2d");
        if (!cx) return null;
        // プレビューで見えている範囲（元画像上の矩形）をそのまま切り取って
        // outW×outH へ描く。矩形の縦横比は枠と一致するため、縦横の倍率は
        // 必ず均等になる。
        const visW = frameW / scale;
        const visH = frameH / scale;
        const sx = img.naturalWidth / 2 - offset.x / scale - visW / 2;
        const sy = img.naturalHeight / 2 - offset.y / scale - visH / 2;
        cx.fillStyle = "#ffffff";
        cx.fillRect(0, 0, outW, outH);
        cx.drawImage(img, sx, sy, visW, visH, 0, 0, outW, outH);
        const base64 = canvas.toDataURL("image/jpeg", quality).split(",")[1] ?? "";
        return base64 || null;
      },
    }),
    [img, frameW, frameH, outW, outH, quality, scale, offset],
  );

  return (
    <>
      <div
        className="relative mx-auto mt-4 overflow-hidden rounded-2xl"
        style={{ width: frameW, height: frameH, background: "var(--surface-alt)", touchAction: "none", cursor: "grab" }}
        role="application"
        aria-label={T.imageEdit.cropAreaAria}
        onPointerDown={(e) => {
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          dragRef.current = { startX: e.clientX, startY: e.clientY, baseX: offset.x, baseY: offset.y };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          setOffset(clampOffset(d.baseX + (e.clientX - d.startX), d.baseY + (e.clientY - d.startY), zoom));
        }}
        onPointerUp={() => { dragRef.current = null; }}
        onPointerCancel={() => { dragRef.current = null; }}
      >
        <img
          src={img.src}
          alt={T.imageEdit.croppingAlt}
          draggable={false}
          className="absolute select-none"
          style={{
            // 画像を「表示倍率での実寸」で描き、枠の中心＋ドラッグ量の位置に置く。
            // object-fit: cover で要素いっぱいに描く方式だと、要素の箱の外側は
            // 描画されず、ドラッグで最初に表示されていた領域の外が空白になる。
            // 実寸描画なら枠外にはみ出した部分も描画済みで、ドラッグで現れる。
            // maxWidth/maxHeight: none は Tailwind プリフライトの
            // img { max-width: 100% } に幅だけ潰される事故の再発防止。
            width: dispW,
            height: dispH,
            maxWidth: "none",
            maxHeight: "none",
            left: (frameW - dispW) / 2 + offset.x,
            top: (frameH - dispH) / 2 + offset.y,
          }}
        />
      </div>
      <label className="mt-4 block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor={zoomId}>
        {T.imageEdit.zoom}
      </label>
      <input
        id={zoomId}
        type="range"
        min={1}
        max={3}
        step={0.01}
        value={zoom}
        onChange={(e) => {
          const z = Number(e.target.value);
          setZoom(z);
          setOffset((o) => clampOffset(o.x, o.y, z));
        }}
        className="mt-1 w-full"
        aria-label={T.imageEdit.zoom}
      />
      <p className="text-xs" style={{ color: "var(--dim)" }}>{T.imageEdit.previewNote}</p>
    </>
  );
}

/**
 * 戻し下書きを入力欄へ復元する。本文が変わった時だけ復元する。
 *バナーは「送った文章は入力欄に戻してあります」も
 * 併記しているため、下書きが戻った理由もバナーで伝わる。
 */
export function useDraftRestore(
  draft: { body: string; fail_reason: string } | null | undefined,
  setDraftText: (v: string) => void,
) {
  const restoredRef = useRef<string | null>(null);
  useEffect(() => {
    if (!draft) {
      restoredRef.current = null;
      return;
    }
    if (draft.body && restoredRef.current !== draft.body) {
      restoredRef.current = draft.body;
      setDraftText(draft.body);
    }
  }, [draft, setDraftText]);
}

/** キャラ画像の変更（トリミング）シート。下余白はキャラ設定・
 * 他のウィンドウと同じく Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照）。 */
export function ImageEditSheet({
  characterId,
  characterName,
  currentImageUrl,
  sourceImageUrl,
  onClose,
}: {
  characterId: number;
  characterName: string;
  currentImageUrl: string | null;
  // 保持JSONに入っている画像URL。URL入力欄の初期値として表示し、
  // 利用者が書き換えられる。URLが残っていないキャラでは null（入力欄は空）。
  sourceImageUrl: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [imgName, setImgName] = useState("");
  const [error, setError] = useState("");
  const [urlInput, setUrlInput] = useState(sourceImageUrl ?? "");
  const cropRef = useRef<ImageCropHandle | null>(null);

  const save = useMutation({
    mutationFn: async (payload: { image_base64: string; image_mime: string }) =>
      await api.updateCharacterImage({ character_id: characterId, image_base64: payload.image_base64, image_mime: payload.image_mime }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["home"] });
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["group"] });
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.common.saveFailed)),
  });

  // サーバ側で取得した画像（base64）をデータURLとして読み込み、
  // ファイル選択と同じ状態（トリミング対象）にする共通処理。
  const applyFetchedImage = (data: { image_base64: string; image_mime: string }, name: string) => {
    const image = new Image();
    image.onload = () => {
      setImg(image);
      setImgName(name);
      setError("");
    };
    image.onerror = () => setError(T.imageEdit.loadImageFailed);
    image.src = `data:${data.image_mime};base64,${data.image_base64}`;
  };

  // URLから取得: 入力欄のURLをキャラの保持情報へ保存すると同時に、サーバ側で
  // その画像を取得し、トリミング対象にする（保存と取得はサーバ側で1回の
  // アクションにまとまっている）。取得に失敗した場合はサーバが返した理由を
  // エラーとして表示し、URLは保存されない。
  const fetchFromUrl = useMutation({
    mutationFn: async (url: string) => await api.fetchCharacterImageFromUrl({ character_id: characterId, url }),
    onSuccess: (data) => {
      // 保存されたURL（一覧の source_image_url）を最新化する。
      queryClient.invalidateQueries({ queryKey: ["home"] });
      applyFetchedImage(data, T.imageEdit.fetchedFromUrlName);
    },
    onError: (e) => setError(errMsg(e, T.imageEdit.fetchFromUrlFailed)),
  });

  const doFetchFromUrl = () => {
    const url = urlInput.trim();
    if (!url) {
      setError(T.imageEdit.urlEmpty);
      return;
    }
    setError("");
    fetchFromUrl.mutate(url);
  };

  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError(T.imageEdit.notImageFile);
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      setImg(image);
      setImgName(file.name);
      setError("");
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setError(T.imageEdit.loadImageFailed);
    };
    image.src = url;
  };

  const doSave = () => {
    if (!img) return;
    const base64 = cropRef.current?.cropToBase64();
    if (!base64) {
      setError(T.imageEdit.processFailed);
      return;
    }
    save.mutate({ image_base64: base64, image_mime: "image/jpeg" });
  };

  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.imageEdit.title(characterName)}>
      <div className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.imageEdit.title(characterName)} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.imageEdit.description}
        </p>

        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hidden"
          aria-label={T.imageEdit.fileInputAria}
          onChange={(e) => {
            onFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {img ? T.imageEdit.chooseAnother : T.imageEdit.chooseFile}
        </button>
        <div className="mt-4">
          <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="image-url-input">
            {T.imageEdit.urlLabel}
          </label>
          <input
            id="image-url-input"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={T.imageEdit.urlPlaceholder}
            aria-label={T.imageEdit.urlInputAria}
            {...FIELDS.fetchCharacterImageFromUrl.url}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (!fetchFromUrl.isPending) doFetchFromUrl();
              }
            }}
            className="mt-1 w-full rounded-xl px-3 py-2.5 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
          <button
            type="button"
            disabled={fetchFromUrl.isPending}
            onClick={doFetchFromUrl}
            className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {fetchFromUrl.isPending ? T.imageEdit.fetchingFromUrl : T.imageEdit.fetchFromUrl}
          </button>
        </div>
        {imgName && <p className="mt-1 truncate text-xs" style={{ color: "var(--dim)" }}>{imgName}</p>}

        {img ? (
          <ImageCropEditor
            ref={cropRef}
            img={img}
            frameW={CROP_VIEW}
            frameH={CROP_VIEW}
            outW={CROP_OUT}
            outH={CROP_OUT}
            quality={0.85}
          />
        ) : (
          currentImageUrl && (
            <div className="mt-4 flex items-center gap-3">
              <img src={currentImageUrl} alt={T.imageEdit.currentAlt(characterName)} draggable={false} width={64} height={64} className="rounded-full object-cover" style={{ width: 64, height: 64 }} />
              <p className="text-sm" style={{ color: "var(--dim)" }}>{T.imageEdit.currentNote}</p>
            </div>
          )
        )}

        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4 flex gap-3">
          <button type="button" onClick={onClose} className="flex-1 rounded-full px-4 py-2.5 font-bold" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {T.common.cancel}
          </button>
          <button
            type="button"
            disabled={!img || save.isPending}
            onClick={doSave}
            className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
            style={{ background: "var(--accent-bg)" }}
          >
            {save.isPending ? T.common.saving : T.imageEdit.saveCropped}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 作成フォーム用の画像選択欄。欄には「画像を指定する」ボタン1つだけを
 * 置き、押すと吹き出しで「ファイルから選ぶ」「URLから取得する」
 * （選択済みの時は「画像を取り外す」も）を選ぶ。ファイルはそのまま
 * 選択画面へ、URLはURL入力欄が出て取得する。選んだ画像は画像変更
 * シートと同じトリミングで決定し、トリミング済み画像（JPEG base64）を
 * 親へ渡す。自動作成・手動作成で共用。URL取得はキャラに紐付かない
 * fetchCreateImageFromUrl を使う。 */
export type SelectedImage = { image_base64: string; image_mime: string };

export function ImageSelectField({
  value,
  onChange,
  urlInput: urlInputProp,
  onUrlInputChange,
}: {
  value: SelectedImage | null;
  onChange: (v: SelectedImage | null) => void;
  /** URL入力欄の文字（入力途中の控え用に呼び出し側が持つ場合）。
   * 渡された時はその値で開き、URL欄も開いた状態から始める。 */
  urlInput?: string;
  onUrlInputChange?: (v: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [urlOpen, setUrlOpen] = useState(() => !!urlInputProp);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [imgName, setImgName] = useState("");
  const [error, setError] = useState("");
  const [urlInputState, setUrlInputState] = useState("");
  const urlInput = urlInputProp ?? urlInputState;
  const setUrlInput = (v: string) => {
    if (onUrlInputChange) onUrlInputChange(v);
    else setUrlInputState(v);
  };
  const cropRef = useRef<ImageCropHandle | null>(null);

  // 吹き出しは外側を押すか Escape で閉じる。
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  // URL入力欄が出たら、そのまま打てるようフォーカスする。
  useEffect(() => {
    if (urlOpen) urlInputRef.current?.focus();
  }, [urlOpen]);

  const applyFetchedImage = (data: { image_base64: string; image_mime: string }, name: string) => {
    const image = new Image();
    image.onload = () => {
      setImg(image);
      setImgName(name);
      setError("");
      setUrlOpen(false);
      // 取得できたらURLの文字は役目を終える（控えには画像自体が残る）。
      setUrlInput("");
    };
    image.onerror = () => setError(T.imageEdit.loadImageFailed);
    image.src = `data:${data.image_mime};base64,${data.image_base64}`;
  };

  const fetchFromUrl = useMutation({
    mutationFn: async (url: string) => await api.fetchCreateImageFromUrl({ url }),
    onSuccess: (data) => applyFetchedImage(data, T.imageEdit.fetchedFromUrlName),
    onError: (e) => setError(errMsg(e, T.imageEdit.fetchFromUrlFailed)),
  });

  const doFetchFromUrl = () => {
    const url = urlInput.trim();
    if (!url) {
      setError(T.imageEdit.urlEmpty);
      return;
    }
    setError("");
    fetchFromUrl.mutate(url);
  };

  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError(T.imageEdit.notImageFile);
      return;
    }
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      setImg(image);
      setImgName(file.name);
      setError("");
      setUrlOpen(false);
      setUrlInput("");
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      setError(T.imageEdit.loadImageFailed);
    };
    image.src = url;
  };

  const decide = () => {
    if (!img) return;
    const base64 = cropRef.current?.cropToBase64();
    if (!base64) {
      setError(T.imageEdit.processFailed);
      return;
    }
    onChange({ image_base64: base64, image_mime: "image/jpeg" });
    setImg(null);
    setImgName("");
    setError("");
  };

  const menuItemClass = "popover-menu-item flex w-full items-center rounded-xl px-3 py-2.5 text-left text-sm font-bold";

  return (
    <div ref={rootRef}>
      {value && !img && (
        <img
          src={`data:${value.image_mime};base64,${value.image_base64}`}
          alt={T.imageEdit.selectedAlt}
          draggable={false}
          width={64}
          height={64}
          className="rounded-full object-cover"
          style={{ width: 64, height: 64 }}
        />
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label={T.imageEdit.fileInputAria}
        onChange={(e) => {
          onFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      <div className="relative mt-3">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          className="w-full rounded-full px-4 py-2.5 font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        >
          {T.imageEdit.specifyImage}
        </button>
        {menuOpen && (
          <div
            role="menu"
            aria-label={T.imageEdit.specifyImageMenuAria}
            className="popover-menu absolute inset-x-0 top-full z-30 mt-2 rounded-2xl p-1.5 shadow-xl"
            style={{
              background: "var(--surface)",
              border: "1px solid var(--border)",
              color: "var(--text)",
              transformOrigin: "top center",
            }}
          >
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                fileRef.current?.click();
              }}
            >
              {T.imageEdit.chooseFromFile}
            </button>
            <button
              type="button"
              role="menuitem"
              className={menuItemClass}
              onClick={() => {
                setMenuOpen(false);
                setError("");
                setUrlOpen(true);
              }}
            >
              {T.imageEdit.chooseFromUrl}
            </button>
            {value && (
              <>
                <div aria-hidden="true" className="mx-2 my-1.5 border-t" style={{ borderColor: "var(--border)" }} />
                <button
                  type="button"
                  role="menuitem"
                  className={menuItemClass}
                  style={{ color: "var(--danger)" }}
                  onClick={() => {
                    setMenuOpen(false);
                    onChange(null);
                  }}
                >
                  {T.imageEdit.removeImage}
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {urlOpen && (
        <div className="mt-3">
          <label className="block text-sm font-bold" style={{ color: "var(--text)" }} htmlFor="create-image-url-input">
            {T.imageEdit.urlLabel}
          </label>
          <input
            ref={urlInputRef}
            id="create-image-url-input"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={T.imageEdit.urlPlaceholder}
            aria-label={T.imageEdit.urlInputAria}
            {...FIELDS.fetchCreateImageFromUrl.url}
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (!fetchFromUrl.isPending) doFetchFromUrl();
              }
            }}
            className="mt-1 w-full rounded-xl px-3 py-2.5 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
          />
          <button
            type="button"
            disabled={fetchFromUrl.isPending}
            onClick={doFetchFromUrl}
            className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {fetchFromUrl.isPending ? T.imageEdit.fetchingFromUrl : T.imageEdit.fetchFromUrl}
          </button>
        </div>
      )}
      {imgName && <p className="mt-1 truncate text-xs" style={{ color: "var(--dim)" }}>{imgName}</p>}
      {img && (
        <>
          <ImageCropEditor
            ref={cropRef}
            img={img}
            frameW={CROP_VIEW}
            frameH={CROP_VIEW}
            outW={CROP_OUT}
            outH={CROP_OUT}
            quality={0.85}
          />
          <button
            type="button"
            onClick={decide}
            className="mt-3 w-full rounded-full px-4 py-2.5 font-bold text-white"
            style={{ background: "var(--accent-bg)" }}
          >
            {T.imageEdit.decideCrop}
          </button>
        </>
      )}
      {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
    </div>
  );
}
