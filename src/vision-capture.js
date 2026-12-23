// @ts-check
// 辨識相機與截圖讀值（計畫 P4-3，主企劃 7.2、9.4；D3、D7）。
// 每台機台一個辨識相機，在夾具正上方往下拍工件頂面，離屏渲染 640×480，不動使用者的畫面。
// 姿態與像素轉換是純函式（Node 測得到）；createCaptureRig 要 WebGL，只在瀏覽器用。
//
// 一次讀值：app.js 把 3D 場景設到關卡那個 tick、貼上這一次截圖的標記 → rig.shoot(工序站) → rig.encode → POST /vision/read。
// 劣化由 Vision 服務依批次快照的情境決定，這裡只送批次、工序、第幾次與 PNG。
import { fixturePosition } from './cnc-front-transfer.js';

// P4-0 實測基準：相機高 0.45（機台座標，乘場景縮放）、垂直視角 77°。1.0 高、40° 時 CNC 被主軸頭擋住
export const CAPTURE = Object.freeze({ width: 640, height: 480, fov: 77, lift: 0.45, near: 0.02, far: 5 });
const HALF_HEIGHT = 0.09; // 工件 0.75×0.18×0.5，夾具高度是工件中心

// 相機姿態（世界座標）。up 是工件局部 −Z（工件 rotation.y＝機台 yaw＋π/2），截圖裡的字是正的
export function capturePose(station, scale = 1) {
  const [x, y, z] = fixturePosition(station), yaw = station.yaw ?? 0, top = y + HALF_HEIGHT;
  return {
    position: [x * scale, (top + CAPTURE.lift) * scale, z * scale],
    target: [x * scale, top * scale, z * scale],
    up: [-Math.cos(yaw), 0, Math.sin(yaw)],
    fov: CAPTURE.fov, near: CAPTURE.near, far: CAPTURE.far * scale,
  };
}

// render target 是線性色彩，讀回後自己轉 sRGB（跟 P4-0B 拍樣板與 fixture 的做法一樣）；WebGL 讀回是下到上，翻成上到下
const SRGB = new Uint8ClampedArray(256).map((_, i) => {
  const v = i / 255;
  return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
});
export function toImagePixels(linear, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = ((height - 1 - y) * width + x) * 4, o = (y * width + x) * 4;
    out[o] = SRGB[linear[i]]; out[o + 1] = SRGB[linear[i + 1]]; out[o + 2] = SRGB[linear[i + 2]]; out[o + 3] = 255;
  }
  return out;
}

// 試拍（D7）有沒有拍到東西：整張同一個顏色代表沒畫出場景
export function blankShot(pixels) {
  for (let i = 4; i < pixels.length; i += 4)
    if (pixels[i] !== pixels[0] || pixels[i + 1] !== pixels[1] || pixels[i + 2] !== pixels[2]) return false;
  return true;
}

// THREE、renderer、scene 由 app.js 給；scale() 是目前的場景縮放（相機姿態每次截圖重算，拉縮放滑桿不用重綁）
export function createCaptureRig({ THREE, renderer, scene, scale = () => 1 }) {
  const { width, height } = CAPTURE;
  const cameras = new Map(); // 工序站 → { camera, station }
  let target = null, canvas = null;

  function render(entry) {
    const pose = capturePose(entry.station, scale()), camera = entry.camera;
    Object.assign(camera, { fov: pose.fov, near: pose.near, far: pose.far });
    camera.updateProjectionMatrix();
    camera.position.set(...pose.position);
    camera.up.set(...pose.up);
    camera.lookAt(...pose.target);
    camera.updateMatrixWorld();
    target ??= new THREE.WebGLRenderTarget(width, height, { samples: 4 });
    const previous = renderer.getRenderTarget(), linear = new Uint8Array(width * height * 4);
    try {
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, linear);
    } finally {
      renderer.setRenderTarget(previous);
    }
    const gl = renderer.getContext(), glError = gl.getError();
    if (glError !== gl.NO_ERROR) throw new Error(`WebGL 錯誤 ${glError}`);
    return toImagePixels(linear, width, height);
  }

  return {
    get bound() { return [...cameras.keys()]; },
    // 依新布局重綁（9.4：先拿掉舊的綁定），每台試拍一張，渲染成功才算就緒。回 { ok, error?, ms, shots }
    bind(stations) {
      const began = performance.now();
      cameras.clear();
      for (const [id, station] of Object.entries(stations))
        cameras.set(id, { station, camera: new THREE.PerspectiveCamera(CAPTURE.fov, width / height, CAPTURE.near, CAPTURE.far) });
      for (const [id, entry] of cameras) {
        try {
          if (blankShot(render(entry))) throw new Error('畫面一片空白');
        } catch (error) {
          cameras.clear();
          return { ok: false, error: `${id} 試拍失敗：${error.message}`, ms: performance.now() - began, shots: 0 };
        }
      }
      return { ok: true, ms: performance.now() - began, shots: cameras.size };
    },
    // 同步渲染一張（呼叫端在這之前把場景設好，之後馬上還原），回 { pixels, render }
    shoot(stationId) {
      const entry = cameras.get(stationId);
      if (!entry) throw new Error(`${stationId} 沒有綁定辨識相機`);
      const began = performance.now();
      return { pixels: render(entry), render: performance.now() - began };
    },
    // 編成 PNG（Vision 服務收 8-bit RGBA），回 { png: Blob, timing: { render, encode } }
    /** @returns {Promise<import('./contracts/capture.js').BlobShot>} */
    async encode(shot) {
      const began = performance.now();
      canvas ??= Object.assign(document.createElement('canvas'), { width, height });
      canvas.getContext('2d').putImageData(new ImageData(shot.pixels, width, height), 0, 0);
      const png = await /** @type {Promise<Blob>} */ (new Promise((resolve, reject) =>
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG 編碼失敗')), 'image/png')));
      return { png, timing: { render: shot.render, encode: performance.now() - began } };
    },
  };
}

// 驅動端的 reader（production-driver.js）：capture 給這一次的 PNG，送 Vision 服務讀值。
// 失敗丟例外，驅動端記成讀不到；roundTrip 是上傳到回應的毫秒（含伺服器解碼）
/** @param {{ capture: (request: import('./contracts/capture.js').ReaderRequest) => Promise<import('./contracts/capture.js').BlobShot>, base?: string, fetch?: typeof fetch }} deps */
export function visionReader({ capture, base = '/vision', fetch: fetchFn = (input, init) => fetch(input, init) }) {
  return async request => {
    const { png, timing } = await capture(request);
    const query = new URLSearchParams({ run: request.run.id, operation: request.operation.id, attempt: String(request.attempt) });
    const began = performance.now();
    const res = await fetchFn(`${base}/read?${query}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    let body;
    try { body = await res.json(); } catch { throw new Error(`Vision 服務回應無法解析（HTTP ${res.status}）`); }
    if (!body.ok) throw new Error(`Vision 服務：${body.message ?? body.code}`);
    return { ...body.reading, timing: { ...body.reading.timing, ...timing, roundTrip: performance.now() - began } };
  };
}
