// 画像トリミングの拡大・縮小の計算（ドラッグ／二本指ピンチ／
// マウスホイール共通）。枠（frameW × frameH）の中で、画像の中心を
// 枠中心から offset だけずらして表示する方式（image-edit.tsx の
// ImageCropEditor）に対する計算だけを切り出したもの。

export const CROP_ZOOM_MIN = 1;
export const CROP_ZOOM_MAX = 3;

export type CropPoint = { x: number; y: number };
export type CropView = { zoom: number; offset: CropPoint };
export type CropFrame = { frameW: number; frameH: number; naturalW: number; naturalH: number };

/**
 * トリミング範囲の保存形式。元画像の幅・高さに対する割合
 * （x / y は左上の位置、width / height は大きさ。いずれも 0〜1）で表す。
 * 画像URLから取得してトリミング保存した時にキャラの保持JSON
 * （代表画像の crop）へ残し、同じURLを再取得した時の初期位置の再現と、
 * JSON書き出し・取り込み時の画像再現に使う。割合で持つため、元画像の
 * 解像度が変わっても同じ構図になる。
 */
export type ImageCropRect = { x: number; y: number; width: number; height: number };

/** 保存形式として妥当な範囲だけを返す（壊れた値は null で、従来通りの初期位置になる）。 */
export function normalizeCropRect(value: unknown): ImageCropRect | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const nums = [r["x"], r["y"], r["width"], r["height"]];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [x, y, width, height] = nums as [number, number, number, number];
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return null;
  if (x + width > 1.000001 || y + height > 1.000001) return null;
  const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  return { x: round(x), y: round(y), width: round(width), height: round(height) };
}

/** 現在の表示状態（拡大率・位置）から、見えている範囲を保存形式へ直す。 */
export function cropRectFromView(view: CropView, frame: CropFrame): ImageCropRect {
  const scale =
    Math.max(frame.frameW / frame.naturalW, frame.frameH / frame.naturalH) * view.zoom;
  const visW = frame.frameW / scale;
  const visH = frame.frameH / scale;
  const sx = frame.naturalW / 2 - view.offset.x / scale - visW / 2;
  const sy = frame.naturalH / 2 - view.offset.y / scale - visH / 2;
  const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
  return normalizeCropRect({
    x: clamp01(sx / frame.naturalW),
    y: clamp01(sy / frame.naturalH),
    width: clamp01(visW / frame.naturalW),
    height: clamp01(visH / frame.naturalH),
  }) ?? { x: 0, y: 0, width: 1, height: 1 };
}

/**
 * 保存した範囲から初期の表示状態を復元する。拡大率は範囲の大きさから
 * 逆算し（枠を覆う最小表示が zoom=1 のため、縦横のうち大きい方の
 * 割合の逆数が拡大率になる）、位置は範囲の中心を枠中心へ合わせる。
 * 元画像の縦横比が保存時と違う場合は、枠に収まる範囲へ寄せ戻す。
 */
export function cropViewFromRect(rect: ImageCropRect, frame: CropFrame): CropView {
  const zoom = clampCropZoom(1 / Math.max(rect.width, rect.height));
  const scale =
    Math.max(frame.frameW / frame.naturalW, frame.frameH / frame.naturalH) * zoom;
  const offset = {
    x: (0.5 - (rect.x + rect.width / 2)) * frame.naturalW * scale,
    y: (0.5 - (rect.y + rect.height / 2)) * frame.naturalH * scale,
  };
  return { zoom, offset: clampCropOffset(offset, zoom, frame) };
}

export function clampCropZoom(zoom: number): number {
  return Math.min(CROP_ZOOM_MAX, Math.max(CROP_ZOOM_MIN, zoom));
}

/** 画像が枠を覆い続ける範囲へ offset を収める。 */
export function clampCropOffset(offset: CropPoint, zoom: number, frame: CropFrame): CropPoint {
  const scale = Math.max(frame.frameW / frame.naturalW, frame.frameH / frame.naturalH) * zoom;
  const maxX = Math.max(0, (frame.naturalW * scale - frame.frameW) / 2);
  const maxY = Math.max(0, (frame.naturalH * scale - frame.frameH) / 2);
  return {
    x: Math.min(maxX, Math.max(-maxX, offset.x)),
    y: Math.min(maxY, Math.max(-maxY, offset.y)),
  };
}

/**
 * 枠内の点 anchor（枠左上原点）の下にある画像の点が、拡大・縮小後も
 * 同じ位置に残るよう offset を合わせる。ホイール拡大でカーソル位置を
 * 中心にするための計算。
 */
export function zoomCropAt(view: CropView, nextZoom: number, anchor: CropPoint, frame: CropFrame): CropView {
  const zoom = clampCropZoom(nextZoom);
  const ratio = zoom / view.zoom;
  const cx = frame.frameW / 2;
  const cy = frame.frameH / 2;
  const offset = {
    x: anchor.x - cx - (anchor.x - cx - view.offset.x) * ratio,
    y: anchor.y - cy - (anchor.y - cy - view.offset.y) * ratio,
  };
  return { zoom, offset: clampCropOffset(offset, zoom, frame) };
}

/**
 * 二本指ピンチ。指の間隔の比で拡大率を決め、開始時に二本指の中点の
 * 下にあった画像の点が、現在の中点の下へ来るよう offset を合わせる
 * （中点の移動がそのままパンになる）。
 */
export function pinchCropView(
  startView: CropView,
  startMid: CropPoint,
  currentMid: CropPoint,
  startDistance: number,
  currentDistance: number,
  frame: CropFrame,
): CropView {
  if (startDistance <= 0) return startView;
  const zoom = clampCropZoom(startView.zoom * (currentDistance / startDistance));
  const ratio = zoom / startView.zoom;
  const cx = frame.frameW / 2;
  const cy = frame.frameH / 2;
  const offset = {
    x: currentMid.x - cx - (startMid.x - cx - startView.offset.x) * ratio,
    y: currentMid.y - cy - (startMid.y - cy - startView.offset.y) * ratio,
  };
  return { zoom, offset: clampCropOffset(offset, zoom, frame) };
}

/**
 * ホイールの回転量から拡大率の倍率を求める。deltaMode は行単位
 * （Firefox のマウスホイール）・ページ単位をピクセル相当へ直す。
 * ctrlKey 付きはトラックパッドのピンチ操作が送る形で、回転量が
 * 小さいため係数を大きくする。
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1);
  return Math.exp(-pixels * (ctrlKey ? 0.01 : 0.0015));
}
