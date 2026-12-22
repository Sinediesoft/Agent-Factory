"""P6-1 檢查（T01、T02）。用法：python services/datagen/check.py <plan.json> <產生好的資料夾>
T01：從清單每 8 張取 1 張重畫，影像雜湊要和 manifest 相同；檔案本身也全部重算雜湊。
T02：畫出來的 14 個字元跟 services/vision/glyphs/ 的瀏覽器樣板比對，各自最像自己（平均像素差 0～1，上限 0.05；I 是整塊實心，不能用相關係數）；微碼每一格中心的深淺等於 zxing 的矩陣。
樣板只在這裡當對照，產生器本身不讀它。
"""
import hashlib, json, sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import cv2, numpy as np
import render as R

CHARS = 'P0123456789OIB'


def crop(gray, size=(24, 40)):
    ys, xs = np.where(gray > 0.5); return cv2.resize(gray[ys.min():ys.max() + 1, xs.min():xs.max() + 1], size, interpolation=cv2.INTER_AREA)


def ink_width(gray):
    ys, xs = np.where(gray > 0.5); return (xs.max() - xs.min() + 1) / (ys.max() - ys.min() + 1)


def redraw(job):
    item, want = job; cv2.setNumThreads(1); return hashlib.sha256(cv2.imencode('.png', R.render(item)[0])[1].tobytes()).hexdigest() == want


def main():
    plan, out = json.loads(Path(sys.argv[1]).read_text()), Path(sys.argv[2]); truths = json.loads((out / 'manifest.json').read_text())
    assert [t['id'] for t in truths] == [i['truth']['id'] for i in plan], 'manifest 與清單不同'
    bad = [t['id'] for t in truths if hashlib.sha256((out / f"{t['id']}.png").read_bytes()).hexdigest() != t['image_sha256']]
    jobs = [(i, t['image_sha256']) for i, t in zip(plan, truths)][::8]
    with ProcessPoolExecutor(6) as pool: again = list(pool.map(redraw, jobs))
    print(f'T01 檔案雜湊 {len(truths) - len(bad)}/{len(truths)}，重畫相同 {sum(again)}/{len(again)}')

    glyphs = {c: 1 - cv2.imread(str(R.HERE.parent / f'vision/glyphs/glyph-{c}.png'), cv2.IMREAD_GRAYSCALE).astype(np.float32) / 255 for c in CHARS}
    own, rival, wrong = {}, {}, []
    for c in CHARS:
        mine = R.draw_serial(c); diff = {g: float(np.abs(crop(mine) - crop(glyphs[g])).mean()) for g in CHARS}
        best = min(diff, key=diff.get); own[c] = diff[c]; rival[c] = min(v for g, v in diff.items() if g != c)
        if best != c or own[c] > .05 or abs(ink_width(mine) - ink_width(glyphs[c])) > .03: wrong.append(c)
    print(f"T02 字元 {len(CHARS) - len(wrong)}/{len(CHARS)}，與自己的像素差最大 {max(own.values()):.3f}，與別字最小 {min(rival.values()):.3f} {wrong}")

    off = 0; rng = np.random.default_rng(0)
    for item in plan:
        s = item['symbol']; m = R.draw_symbol(rng, s, item['truth']['style'], .37); y0 = R.MH - R.MARGIN - s['height'] * R.MODULE
        got = m[y0 + R.MODULE // 2::R.MODULE, R.MARGIN + R.MODULE // 2::R.MODULE][:s['height'], :s['width']] > .5
        off += int((got.ravel() != np.array(s['dark'], bool)).any())
    print(f'T02 微碼矩陣相同 {len(plan) - off}/{len(plan)}')
    sys.exit(bool(bad or not all(again) or wrong or off))


if __name__ == '__main__': main()
