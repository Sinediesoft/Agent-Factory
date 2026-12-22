"""P6 合成影像：依 plan.mjs 的清單畫標記、底紋與劣化（計畫 4.1，參數在 spec.v1.json）。
用法：python services/datagen/render.py plan.json <輸出資料夾>
每張的亂數只來自清單裡的 seed，所以平行跑或重跑，影像都相同。

順序照實際拍攝：表面（底紋、標記、刀紋、遮擋）→ 擺放與透視 → 對比 → 反光 → 模糊 → 雜訊。
"""
import hashlib, json, os, sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import cv2, numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
SPEC = json.loads((HERE / 'spec.v1.json').read_text())
FONT = HERE.parent.parent / 'public/fonts/barlow-condensed-bold-latin.woff2'
W, H = SPEC['image']['width'], SPEC['image']['height']
PAD = 80            # 表面四周多畫一圈，透視變形後畫面邊緣仍是真的底紋與刀紋
SW, SH = W + 2 * PAD, H + 2 * PAD
MW, MH, MODULE, MARGIN, BASELINE, FONT_PX = 750, 500, 20, 40, 170, 150   # 與 src/workpiece-marking.js 的 MARK 相同


def field(rng, sx, sy):
    f = cv2.GaussianBlur(rng.normal(0, 1, (SH, SW)).astype(np.float32), (0, 0), sigmaX=sx, sigmaY=sy)
    return f / f.std()


def texture(rng, material):
    if material == 'brushed': t = field(rng, 40, 0.6)                              # 拉絲：單向細紋
    elif material == 'ground': t = field(rng, 12, 0.8) + 0.6 * field(rng, 0.8, 30)   # 研磨：交叉短紋
    else: t = field(rng, 1.8, 1.8)                                                # 放電：顆粒
    return t / t.std()


def draw_serial(serial):
    """與 workpiece-marking.js 的 drawSerial 同一套畫法：數字 0 加斜線，字母 O 不加"""
    im = Image.new('L', (MW, MH), 0); d = ImageDraw.Draw(im); font = ImageFont.truetype(str(FONT), FONT_PX); x = MARGIN
    for ch in serial:
        d.text((x, BASELINE), ch, font=font, fill=255, anchor='ls'); w = font.getlength(ch)
        if ch == '0':
            h = -font.getbbox('0', anchor='ls')[1]; a = np.array([x + w * .28, BASELINE - h * .22]); b = np.array([x + w * .72, BASELINE - h * .78])
            n = np.array([-(b - a)[1], (b - a)[0]]) / np.linalg.norm(b - a) * h * .055
            d.polygon([tuple(a + n), tuple(b + n), tuple(b - n), tuple(a - n)], fill=255)
        x += w
    return np.asarray(im, np.float32) / 255


def draw_symbol(rng, symbol, style, radius):
    m = np.zeros((MH, MW), np.float32); y0 = MH - MARGIN - symbol['height'] * MODULE; jitter = SPEC['surface']['dot_jitter_module'] * MODULE
    for i, dark in enumerate(symbol['dark']):
        if not dark: continue
        x, y = MARGIN + i % symbol['width'] * MODULE, y0 + i // symbol['width'] * MODULE
        if style == 'solid': m[y:y + MODULE, x:x + MODULE] = 1
        else:
            cx, cy = x + MODULE / 2 + rng.normal(0, jitter), y + MODULE / 2 + rng.normal(0, jitter)
            cv2.circle(m, (round(cx * 16), round(cy * 16)), round(radius * MODULE * 16), 1, -1, cv2.LINE_AA, 4)
    return m


def render(item):
    truth, symbol = item['truth'], item['symbol']; rng = np.random.default_rng(truth['seed']); level = SPEC['levels'][truth['level']]
    pick = lambda span: float(rng.uniform(*span))
    p = {k: pick(v) for group in (SPEC['placement'], {k: v for k, v in SPEC['surface'].items() if isinstance(v, list)}) for k, v in group.items() if k != 'shift_px'}
    p['shift_px'] = [pick(SPEC['placement']['shift_px']) for _ in 'xy']
    p.update({k: int(rng.integers(v[0], v[1] + 1)) if k == 'scratches' else pick(v) for k, v in level.items()})

    # 表面：標記縮放擺到畫面，底紋用畫面解析度直接產生
    mark = np.maximum(draw_symbol(rng, symbol, truth['style'], p['dot_radius_module']), draw_serial(truth['serial']))
    a = np.deg2rad(p['rotate_deg']); s = p['scale']; M = np.array([[np.cos(a), -np.sin(a), 0], [np.sin(a), np.cos(a), 0]]) * s
    M[:, 2] = np.array([SW / 2, SH / 2]) + p['shift_px'] - M[:, :2] @ np.array([MW / 2, MH / 2])
    mark = cv2.warpAffine(cv2.GaussianBlur(mark, (0, 0), 0.6), M, (SW, SH), flags=cv2.INTER_LINEAR)
    on_mark = lambda: M @ np.array([rng.uniform(MARGIN, 560), rng.uniform(70, 440), 1.0])   # 標記範圍內隨機一點
    glare_at = on_mark() if 'glare' in p else None
    f = p['base_gray'] + p['texture_sigma'] * texture(rng, truth['material']) + 5 * field(rng, 120, 120)
    f = f * (1 - mark) + (p['ink_gray'] + SPEC['surface']['ink_sigma'] * field(rng, 1.5, 1.5)) * mark
    f = f.astype(np.float32)
    angle = rng.uniform(-0.12, 0.12)
    for _ in range(p.get('scratches', 0)):   # 刀紋：近乎平行、深淺不一
        y = rng.uniform(0, SH); layer = np.zeros_like(f); tone = float(rng.choice([95, 225]))
        cv2.line(layer, (0, round(y * 16)), (SW * 16, round((y + SW * np.tan(angle + rng.normal(0, .01))) * 16)), rng.uniform(.4, .9), int(rng.integers(1, 3)), cv2.LINE_AA, 4)
        f = f * (1 - layer) + tone * layer
    yy, xx = np.mgrid[0:SH, 0:SW]
    if 'occlude_area' in p:                  # 遮擋：標記上一塊污漬。取離反光最遠的候選點，兩種劣化才不會疊在同一處
        cx, cy = max((on_mark() for _ in range(8)), key=lambda q: np.hypot(*(q - glare_at))); r = np.sqrt(p['occlude_area'] * 520 * 400 * s * s / np.pi)
        layer = np.clip((r - np.hypot(xx - cx, yy - cy) - 5 * field(rng, 9, 9)) / 2, 0, 1)
        f = f * (1 - layer) + 118 * layer; p['occlude_at'] = [float(cx - PAD), float(cy - PAD)]

    # 鏡頭：先裁回畫面大小，透視時上緣兩側內縮
    t = p.get('tilt', 0); shift = np.float32([PAD, PAD]); corners = np.float32([[0, 0], [W, 0], [W, H], [0, H]])
    inset = np.float32([[W * t, H * t / 2], [W * (1 - t), H * t / 2], [W, H], [0, H]])
    f = cv2.warpPerspective(f, cv2.getPerspectiveTransform(corners + shift, inset), (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    if 'contrast' in p: f = 128 + (f - 128) * p['contrast']
    if 'glare' in p:                         # 反光：中心落在標記上，往白色混合
        cx, cy = glare_at - PAD; yy, xx = np.mgrid[0:H, 0:W]
        g = p['glare'] * np.exp(-((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * p['glare_radius_px'] ** 2)); f = f * (1 - g) + 255 * g; p['glare_at'] = [float(cx), float(cy)]
    if 'blur_px' in p: f = cv2.GaussianBlur(f.astype(np.float32), (0, 0), p['blur_px'])
    if 'noise' in p: f = f + rng.normal(0, p['noise'], f.shape)
    return cv2.cvtColor(np.clip(np.rint(f), 0, 255).astype(np.uint8), cv2.COLOR_GRAY2BGR), p


def write(job):
    item, out = job; cv2.setNumThreads(1); image, params = render(item); ok, png = cv2.imencode('.png', image)
    if not ok: raise RuntimeError(item['truth']['id'])
    data = png.tobytes(); name = item['truth']['id']
    truth = {**item['truth'], 'params': params, 'image_sha256': hashlib.sha256(data).hexdigest()}
    (out / f'{name}.png').write_bytes(data)
    (out / f'{name}.json').write_text(json.dumps(truth, ensure_ascii=False, indent=1) + '\n')
    return truth


def main():
    plan, out = json.loads(Path(sys.argv[1]).read_text()), Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(max(1, (os.cpu_count() or 2) - 4)) as pool: truths = list(pool.map(write, [(i, out) for i in plan]))
    (out / 'manifest.json').write_text(json.dumps(truths, ensure_ascii=False) + '\n')
    print(f'{len(truths)} 張 → {out}')


if __name__ == '__main__': main()
