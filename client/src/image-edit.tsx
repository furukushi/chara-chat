import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { errMsg, FIELDS } from "./shared";
import { SheetHeader, useBackdropClose } from "./sheets";
import {
  CROP_ZOOM_MAX,
  CROP_ZOOM_MIN,
  clampCropOffset,
  cropRectFromView,
  cropViewFromRect,
  normalizeCropRect,
  pinchCropView,
  wheelZoomFactor,
  zoomCropAt,
  type CropFrame,
  type CropPoint,
  type CropView,
  type ImageCropRect,
} from "./crop-zoom";


// ------------------------------------------------------------------ image edit

const CROP_VIEW = 280;
const CROP_OUT = 512;

// ------------------------------------------------------------------ トリミング編集部品
//
// 画像のトリミング範囲の指定（ドラッグで位置調整、二本指ピンチ／
// マウスホイール／スライダーで拡大・縮小）の共通部品。
// 枠の大きさ（frameW × frameH）と出力サイズ（outW × outH）を
// 渡し、切り取り範囲の縦横比はその比で固定される。キャラ画像の変更
// （正方形）と小説の表紙設定（2:3）で共用する。保存ボタンは画面ごとに
// 置き場所が違うため親が持ち、切り取りの実行は ref（cropToBase64）
// 経由で親から呼ぶ。
export type ImageCropHandle = {
  /** 現在の範囲を outW×outH の JPEG に切り取って base64 を返す。失敗時は null。 */
  cropToBase64: () => string | null;
  /** 現在のトリミング範囲（元画像に対する割合）。保存して再現するために使う。 */
  cropRect: () => ImageCropRect;
};

export function ImageCropEditor({
  img,
  frameW,
  frameH,
  outW,
  outH,
  quality = 0.9,
  initialCrop = null,
  ref,
}: {
  img: HTMLImageElement;
  frameW: number;
  frameH: number;
  outW: number;
  outH: number;
  quality?: number;
  /** 前回保存したトリミング範囲。渡すと初期位置をその範囲で開く。 */
  initialCrop?: ImageCropRect | null;
  ref?: Ref<ImageCropHandle>;
}) {
  const [view, setView] = useState<CropView>(() => {
    const crop = normalizeCropRect(initialCrop);
    return crop
      ? cropViewFromRect(crop, {
          frameW,
          frameH,
          naturalW: img.naturalWidth,
          naturalH: img.naturalHeight,
        })
      : { zoom: 1, offset: { x: 0, y: 0 } };
  });
  const { zoom, offset } = view;
  // ジェスチャ／ホイールのハンドラは再描画を待たずに連続で来るため、
  // 現在の表示状態は ref にも持って即時に読み書きする。
  const viewRef = useRef(view);
  const frameRef = useRef<HTMLDivElement>(null);
  // 枠の上で押されている指／マウス（pointerId → 画面座標）。
  const pointersRef = useRef(new Map<number, CropPoint>());
  // 進行中の操作の開始時点の控え。開始時点から計算することで、
  // 途中の丸めや再描画の遅れで位置がずれていかないようにする。
  const gestureRef = useRef<
    | { kind: "drag"; pointerId: number; start: CropPoint; baseOffset: CropPoint }
    | { kind: "pinch"; startDistance: number; startMid: CropPoint; baseView: CropView }
    | null
  >(null);
  const zoomId = useId();

  const frame: CropFrame = { frameW, frameH, naturalW: img.naturalWidth, naturalH: img.naturalHeight };
  const applyView = (next: CropView) => {
    viewRef.current = next;
    setView(next);
  };

  // 画像が差し替わったら、拡大率と位置を初期状態へ戻す。前回保存した
  // トリミング範囲（initialCrop）が渡されていれば、その範囲を初期位置
  // として再現する。
  useEffect(() => {
    pointersRef.current.clear();
    gestureRef.current = null;
    const crop = normalizeCropRect(initialCrop);
    applyView(
      crop
        ? cropViewFromRect(crop, {
            frameW,
            frameH,
            naturalW: img.naturalWidth,
            naturalH: img.naturalHeight,
          })
        : { zoom: 1, offset: { x: 0, y: 0 } },
    );
    // applyView は ref と state の更新だけのため、img の差し替えでだけ行う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img]);

  const baseScale = Math.max(frameW / img.naturalWidth, frameH / img.naturalHeight);
  const scale = baseScale * zoom;
  // プレビューに実際に描く画像の表示サイズ（px）。枠より大きい実寸で描くことで、
  // ドラッグで枠外へ動かしても、元々はみ出していた部分がそのまま現れる。
  const dispW = img.naturalWidth * scale;
  const dispH = img.naturalHeight * scale;

  // 画面座標を枠左上原点の座標へ直す。
  const toFramePoint = (clientX: number, clientY: number): CropPoint => {
    const rect = frameRef.current?.getBoundingClientRect();
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) };
  };

  // 押されている指の数に合わせて操作を始める／切り替える。
  // 1本ならドラッグ、2本以上なら先の2本でピンチ。指が増減した時点の
  // 表示状態を控え直すため、切り替えで画像が跳ねない。
  const startGesture = () => {
    const points = [...pointersRef.current.entries()];
    const first = points[0];
    if (!first) {
      gestureRef.current = null;
      return;
    }
    const second = points[1];
    if (!second) {
      gestureRef.current = {
        kind: "drag",
        pointerId: first[0],
        start: first[1],
        baseOffset: viewRef.current.offset,
      };
      return;
    }
    const [a, b] = [first[1], second[1]];
    gestureRef.current = {
      kind: "pinch",
      startDistance: Math.hypot(b.x - a.x, b.y - a.y),
      startMid: toFramePoint((a.x + b.x) / 2, (a.y + b.y) / 2),
      baseView: viewRef.current,
    };
  };

  // マウスホイール（トラックパッドのピンチ含む）で、カーソル位置を
  // 中心に拡大・縮小する。React の onWheel では preventDefault が
  // 効かず背後のシートがスクロールしてしまうため、passive: false の
  // ネイティブリスナーで受ける。iOS Safari のページ自体のピンチ
  // 拡大（gesturestart）も枠の上では止める（touchAction: "none" と併用）。
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const current = viewRef.current;
      const anchor = toFramePoint(e.clientX, e.clientY);
      applyView(
        zoomCropAt(current, current.zoom * wheelZoomFactor(e.deltaY, e.deltaMode, e.ctrlKey), anchor, frame),
      );
    };
    const onGestureStart = (e: Event) => e.preventDefault();
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
    };
    // frame は img と枠サイズから毎回作る値のため、その元が変わった時だけ付け直す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img, frameW, frameH]);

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
      cropRect: () =>
        cropRectFromView(viewRef.current, {
          frameW,
          frameH,
          naturalW: img.naturalWidth,
          naturalH: img.naturalHeight,
        }),
    }),
    [img, frameW, frameH, outW, outH, quality, scale, offset],
  );

  return (
    <>
      <div
        ref={frameRef}
        className="relative mx-auto mt-4 overflow-hidden rounded-2xl"
        style={{ width: frameW, height: frameH, background: "var(--surface-alt)", touchAction: "none", cursor: "grab" }}
        role="application"
        aria-label={T.imageEdit.cropAreaAria}
        onPointerDown={(e) => {
          // マウスは左ボタンだけ。右クリック等でドラッグを始めない。
          if (e.pointerType === "mouse" && e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* WebView 等でキャプチャ取得に失敗してもドラッグ操作は継続する */
          }
          pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          startGesture();
        }}
        onPointerMove={(e) => {
          if (!pointersRef.current.has(e.pointerId)) return;
          pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          const gesture = gestureRef.current;
          if (!gesture) return;
          if (gesture.kind === "drag") {
            if (gesture.pointerId !== e.pointerId) return;
            const current = viewRef.current;
            applyView({
              zoom: current.zoom,
              offset: clampCropOffset(
                {
                  x: gesture.baseOffset.x + (e.clientX - gesture.start.x),
                  y: gesture.baseOffset.y + (e.clientY - gesture.start.y),
                },
                current.zoom,
                frame,
              ),
            });
            return;
          }
          const points = [...pointersRef.current.values()];
          const [a, b] = [points[0], points[1]];
          if (!a || !b) return;
          applyView(
            pinchCropView(
              gesture.baseView,
              gesture.startMid,
              toFramePoint((a.x + b.x) / 2, (a.y + b.y) / 2),
              gesture.startDistance,
              Math.hypot(b.x - a.x, b.y - a.y),
              frame,
            ),
          );
        }}
        onPointerUp={(e) => {
          pointersRef.current.delete(e.pointerId);
          // 残った指で操作を続ける（ピンチ→1本指ドラッグ等）。
          startGesture();
        }}
        onPointerCancel={(e) => {
          pointersRef.current.delete(e.pointerId);
          startGesture();
        }}
        onLostPointerCapture={(e) => {
          if (!pointersRef.current.has(e.pointerId)) return;
          pointersRef.current.delete(e.pointerId);
          startGesture();
        }}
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
        min={CROP_ZOOM_MIN}
        max={CROP_ZOOM_MAX}
        step={0.01}
        value={zoom}
        onChange={(e) => {
          const z = Number(e.target.value);
          applyView({ zoom: z, offset: clampCropOffset(viewRef.current.offset, z, frame) });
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
  // 現在トリミング対象になっている画像の取得元URL（URLから取得した
  // 場合だけ。ファイル選択では null）。保存時にトリミング範囲と一緒に
  // 渡し、次回同じURLを取得した時の初期位置再現に使う。
  const [fetchedUrl, setFetchedUrl] = useState<string | null>(null);
  // 前回保存したトリミング範囲（URLが書き換えられていない時だけ
  // サーバから返る）。トリミングの初期位置として再現する。
  const [initialCrop, setInitialCrop] = useState<ImageCropRect | null>(null);
  const cropRef = useRef<ImageCropHandle | null>(null);

  useEffect(() => {
    const src = img?.src;
    if (!src || !src.startsWith("blob:")) return;
    return () => URL.revokeObjectURL(src);
  }, [img]);

  const save = useMutation({
    mutationFn: async (payload: {
      image_base64: string;
      image_mime: string;
      source_image_url?: string;
      image_crop?: ImageCropRect;
    }) =>
      await api.updateCharacterImage({
        character_id: characterId,
        image_base64: payload.image_base64,
        image_mime: payload.image_mime,
        ...(payload.source_image_url && payload.image_crop
          ? { source_image_url: payload.source_image_url, image_crop: payload.image_crop }
          : {}),
      }),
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
  // 前回保存したトリミング範囲が返っていれば初期位置として渡す
  // （URLが書き換えられていた場合はサーバが null を返す）。
  const applyFetchedImage = (
    data: { image_base64: string; image_mime: string; image_crop: ImageCropRect | null },
    name: string,
    url: string,
  ) => {
    const image = new Image();
    image.onload = () => {
      setInitialCrop(normalizeCropRect(data.image_crop));
      setFetchedUrl(url);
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
    mutationFn: async (url: string) => ({
      data: await api.fetchCharacterImageFromUrl({ character_id: characterId, url }),
      url,
    }),
    onSuccess: ({ data, url }) => {
      // 保存されたURL（一覧の source_image_url）を最新化する。
      queryClient.invalidateQueries({ queryKey: ["home"] });
      applyFetchedImage(data, T.imageEdit.fetchedFromUrlName, url);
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
      // ファイル選択の画像はURL取得ではないため、トリミング範囲の
      // 保存・再現の対象にしない。
      setFetchedUrl(null);
      setInitialCrop(null);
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
    // URLから取得した画像は、どうトリミングしたか（範囲）も一緒に
    // 保存する。次回同じURLを取得した時の初期位置と、JSON書き出し・
    // 取り込み時の画像再現に使う。
    save.mutate({
      image_base64: base64,
      image_mime: "image/jpeg",
      ...(fetchedUrl
        ? { source_image_url: fetchedUrl, image_crop: cropRef.current?.cropRect() }
        : {}),
    });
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
            initialCrop={initialCrop}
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
 * 置き、押すと別ウィンドウを開いて、その中で「ファイルから選ぶ」と
 * URL入力・取得（選択済みの時は「画像を取り外す」も）を行う。
 * 吹き出しだと背後の「後はMuseに任せる」等と重なって誤タップを
 * 誘うため、ウィンドウで完結させる。選んだ画像のトリミングも
 * 別ウィンドウで決めさせる。決定したトリミング済み画像
 * （JPEG base64）を親へ渡す。自動作成・手動作成で共用。URL取得は
 * キャラに紐付かない fetchCreateImageFromUrl を使う。 */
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
   * 渡された時はウィンドウ内のURL欄にその値が入った状態で開く。 */
  urlInput?: string;
  onUrlInputChange?: (v: string) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const urlInputId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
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

  useEffect(() => {
    const src = img?.src;
    if (!src || !src.startsWith("blob:")) return;
    return () => URL.revokeObjectURL(src);
  }, [img]);

  // ピッカーを閉じた後やアンマウント後に完了したURL取得の結果を無視するための世代番号。
  const pickerSessionRef = useRef(0);
  const pickerOpenRef = useRef(false);
  pickerOpenRef.current = pickerOpen;
  useEffect(() => {
    if (!pickerOpen) {
      pickerSessionRef.current += 1;
    }
  }, [pickerOpen]);
  useEffect(
    () => () => {
      pickerSessionRef.current += 1;
    },
    [],
  );

  // 指定ウィンドウは Escape でも閉じる（背景タップは useBackdropClose）。
  useEffect(() => {
    if (!pickerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [pickerOpen]);

  const applyFetchedImage = (
    data: { image_base64: string; image_mime: string },
    name: string,
    session: number,
  ) => {
    if (session !== pickerSessionRef.current || !pickerOpenRef.current) return;
    const image = new Image();
    image.onload = () => {
      if (session !== pickerSessionRef.current || !pickerOpenRef.current) return;
      setImg(image);
      setImgName(name);
      setError("");
      setPickerOpen(false);
      // 取得できたらURLの文字は役目を終える（控えには画像自体が残る）。
      setUrlInput("");
    };
    image.onerror = () => {
      if (session !== pickerSessionRef.current || !pickerOpenRef.current) return;
      setError(T.imageEdit.loadImageFailed);
    };
    image.src = `data:${data.image_mime};base64,${data.image_base64}`;
  };

  const fetchFromUrl = useMutation({
    mutationFn: async (args: { url: string; session: number }) => ({
      data: await api.fetchCreateImageFromUrl({ url: args.url }),
      session: args.session,
    }),
    onSuccess: ({ data, session }) =>
      applyFetchedImage(data, T.imageEdit.fetchedFromUrlName, session),
    onError: (e, args) => {
      if (args.session !== pickerSessionRef.current || !pickerOpenRef.current) return;
      setError(errMsg(e, T.imageEdit.fetchFromUrlFailed));
    },
  });

  const doFetchFromUrl = () => {
    const url = urlInput.trim();
    if (!url) {
      setError(T.imageEdit.urlEmpty);
      return;
    }
    setError("");
    fetchFromUrl.mutate({ url, session: pickerSessionRef.current });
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
      setPickerOpen(false);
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

  // トリミングをやめる。選択済みの画像（value）はそのまま残る。
  const cancelCrop = () => {
    setImg(null);
    setImgName("");
    setError("");
  };
  const cropBackdrop = useBackdropClose(cancelCrop);

  // トリミングウィンドウは Escape でも閉じる（キャンセルと同じ）。
  useEffect(() => {
    if (!img) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelCrop();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // cancelCrop は state の初期化だけのため、img の有無で付け外しする。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img]);

  const pickerBackdrop = useBackdropClose(() => setPickerOpen(false));

  return (
    <div>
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
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={pickerOpen}
        onClick={() => {
          setError("");
          setPickerOpen(true);
        }}
        className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
      >
        {T.imageEdit.specifyImage}
      </button>
      {/* 画像の指定は別ウィンドウで完結させる。吹き出しだと背後の
          「後はMuseに任せる」等と重なり誤タップを誘うため。ファイル
          選択・URL入力と取得・取り外しは全てこの中にある。 */}
      {pickerOpen && (
        <div
          className="sheet-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={T.imageEdit.specifyImage}
          {...pickerBackdrop}
        >
          <div
            className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5"
            style={{ background: "var(--surface)", color: "var(--text)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <SheetHeader
              title={T.imageEdit.specifyImage}
              closeAria={T.common.close}
              onClose={() => setPickerOpen(false)}
            />
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.imageEdit.chooseFromFile}
            </button>
            <div className="mt-4">
              <label className="block text-sm font-bold" htmlFor={urlInputId}>
                {T.imageEdit.urlLabel}
              </label>
              <input
                id={urlInputId}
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
            {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
            {value && (
              <button
                type="button"
                onClick={() => {
                  setPickerOpen(false);
                  onChange(null);
                }}
                className="mt-4 w-full rounded-full px-4 py-2.5 font-bold"
                style={{ background: "var(--danger-soft)", color: "var(--danger)" }}
              >
                {T.imageEdit.removeImage}
              </button>
            )}
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.common.cancel}
            </button>
          </div>
        </div>
      )}
      {error && !img && !pickerOpen && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
      {/* トリミングは別ウィンドウで決めさせる。ウィンドウが画面全体を
          覆うため、決定（またはキャンセル）するまで背後のフォーム
          （「後はMuseに任せる」等）は押せない。 */}
      {img && (
        <div
          className="sheet-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={T.imageEdit.cropTitle}
          {...cropBackdrop}
        >
          <div
            className="max-h-full w-full max-w-md overflow-y-auto rounded-3xl p-5"
            style={{ background: "var(--surface)", color: "var(--text)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <SheetHeader title={T.imageEdit.cropTitle} closeAria={T.common.close} onClose={cancelCrop} />
            {imgName && <p className="mt-1 truncate text-xs" style={{ color: "var(--dim)" }}>{imgName}</p>}
            <ImageCropEditor
              ref={cropRef}
              img={img}
              frameW={CROP_VIEW}
              frameH={CROP_VIEW}
              outW={CROP_OUT}
              outH={CROP_OUT}
              quality={0.85}
            />
            {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
            <div className="mt-4 flex gap-3">
              <button
                type="button"
                onClick={cancelCrop}
                className="flex-1 rounded-full px-4 py-2.5 font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.common.cancel}
              </button>
              <button
                type="button"
                onClick={decide}
                className="flex-1 rounded-full px-4 py-2.5 font-bold text-white"
                style={{ background: "var(--accent-bg)" }}
              >
                {T.imageEdit.decideCrop}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
