// 画像トリミングの拡大・縮小の計算（ドラッグ／二本指ピンチ／
// マウスホイール共通）。枠（frameW × frameH）の中で、画像の中心を
// 枠中心から offset だけずらして表示する方式（image-edit.tsx の
// ImageCropEditor）に対する計算だけを切り出したもの。

export const CROP_ZOOM_MIN = 1;
export const CROP_ZOOM_MAX = 3;

export type CropPoint = { x: number; y: number };
export type CropView = { zoom: number; offset: CropPoint };
export type CropFrame = { frameW: number; frameH: number; naturalW: number; naturalH: number };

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
