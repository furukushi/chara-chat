import assert from "node:assert/strict";
import test from "node:test";
import {
  clampCropOffset,
  cropRectFromView,
  cropViewFromRect,
  pinchCropView,
  wheelZoomFactor,
  zoomCropAt,
  type CropFrame,
} from "../client/src/crop-zoom";

// 画像トリミングの拡大・縮小（二本指ピンチ／マウスホイール）の計算。
// 枠 280×280、元画像 1000×500（横長）で確認する。

const frame: CropFrame = { frameW: 280, frameH: 280, naturalW: 1000, naturalH: 500 };

test("ホイール拡大はカーソル位置の画像の点をその場に残す", () => {
  // 枠中心 (140,140) から右へ 70 の点で 2 倍に拡大すると、
  // その点の下の画像が動かないよう中心が左へ 70 ずれる。
  const view = zoomCropAt({ zoom: 1, offset: { x: 0, y: 0 } }, 2, { x: 210, y: 140 }, frame);
  assert.equal(view.zoom, 2);
  assert.equal(view.offset.x, -70);
  assert.equal(view.offset.y, 0);
});

test("拡大率は 1〜3 倍に収まる", () => {
  const center = { x: 140, y: 140 };
  assert.equal(zoomCropAt({ zoom: 2, offset: { x: 0, y: 0 } }, 10, center, frame).zoom, 3);
  assert.equal(zoomCropAt({ zoom: 2, offset: { x: 0, y: 0 } }, 0.1, center, frame).zoom, 1);
});

test("縮小で画像が枠から外れる位置は寄せ戻される", () => {
  // zoom 1 では縦方向は枠にぴったり（500 × 0.56 = 280）でずらせない。
  assert.deepEqual(clampCropOffset({ x: 0, y: 50 }, 1, frame), { x: 0, y: 0 });
  const view = zoomCropAt({ zoom: 2, offset: { x: 0, y: 100 } }, 1, { x: 140, y: 140 }, frame);
  assert.equal(view.offset.y, 0);
});

test("ピンチは指の間隔の比で拡大し、中点の移動がパンになる", () => {
  // 間隔 100 → 200 で 2 倍、中点が右へ 20 動いた分だけ中心も右へ動く。
  const view = pinchCropView(
    { zoom: 1, offset: { x: 0, y: 0 } },
    { x: 140, y: 140 },
    { x: 160, y: 140 },
    100,
    200,
    frame,
  );
  assert.equal(view.zoom, 2);
  assert.equal(view.offset.x, 20);
  assert.equal(view.offset.y, 0);
});

test("ピンチで間隔が変わらなければ中点の移動分だけ動く", () => {
  const view = pinchCropView(
    { zoom: 2, offset: { x: 10, y: 0 } },
    { x: 140, y: 140 },
    { x: 110, y: 140 },
    100,
    100,
    frame,
  );
  assert.equal(view.zoom, 2);
  assert.equal(view.offset.x, -20);
});

test("ホイールは上回転で拡大、下回転で縮小する", () => {
  assert.ok(wheelZoomFactor(-100, 0, false) > 1);
  assert.ok(wheelZoomFactor(100, 0, false) < 1);
  // 行単位（deltaMode 1）はピクセル相当へ直してから効く。
  assert.ok(Math.abs(wheelZoomFactor(-3, 1, false) - wheelZoomFactor(-48, 0, false)) < 1e-5);
  // トラックパッドのピンチ（ctrlKey）は小さい回転量でも効く。
  assert.ok(wheelZoomFactor(-10, 0, true) > wheelZoomFactor(-10, 0, false));
});

test("トリミング範囲の保存と復元で表示状態が戻る", () => {
  // 横長画像（1000×500）を2倍に拡大し、右へ寄せた状態。
  const view = { zoom: 2, offset: { x: -70, y: 20 } };
  const rect = cropRectFromView(view, frame);
  // 見えている範囲は 250×250（元画像の 0.25 × 0.5）。
  assert.equal(rect.width, 0.25);
  assert.equal(rect.height, 0.5);
  const restored = cropViewFromRect(rect, frame);
  assert.ok(Math.abs(restored.zoom - view.zoom) < 1e-5);
  assert.ok(Math.abs(restored.offset.x - view.offset.x) < 1e-3);
  assert.ok(Math.abs(restored.offset.y - view.offset.y) < 1e-3);
});

test("縦長画像でも範囲の保存と復元で表示状態が戻る", () => {
  const tall: CropFrame = { frameW: 280, frameH: 280, naturalW: 500, naturalH: 1000 };
  const view = { zoom: 1.5, offset: { x: 30, y: -90 } };
  const rect = cropRectFromView(view, tall);
  const restored = cropViewFromRect(rect, tall);
  assert.ok(Math.abs(restored.zoom - view.zoom) < 1e-5);
  assert.ok(Math.abs(restored.offset.x - view.offset.x) < 1e-3);
  assert.ok(Math.abs(restored.offset.y - view.offset.y) < 1e-3);
});

test("初期状態の範囲は中央の正方形になる", () => {
  const rect = cropRectFromView({ zoom: 1, offset: { x: 0, y: 0 } }, frame);
  assert.deepEqual(rect, { x: 0.25, y: 0, width: 0.5, height: 1 });
});
