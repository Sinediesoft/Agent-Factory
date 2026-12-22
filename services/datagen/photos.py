"""公開實拍照片 → 轉正、縮放後的 PNG 與正解清單（P6-3）。只轉檔，不解碼，也不引用 services/vision。

用法：photos.py <來源資料夾> <輸出資料夾> <iphone-dev|iphone-test|metal> [--long-side N]
尺寸寫在 photos.v1.json 的 long_side。--long-side 只給開發組試尺寸用，驗收組一律照規格檔。
來源檔的雜湊、影像數、碼數或內容數任一不符就停止，什麼都不輸出。
"""
import argparse, hashlib, io, json, pathlib, sys
from PIL import Image, ImageOps

SPEC = json.loads((pathlib.Path(__file__).parent / 'photos.v1.json').read_text())
sha = lambda b: hashlib.sha256(b).hexdigest()


def verified(source, group):
    """回傳 {相對路徑: 位元組}；缺檔或雜湊不符就停止，並列出全部不符的檔案"""
    data, bad = {}, []
    for name, want in group['files'].items():
        path = source / name
        data[name] = path.read_bytes() if path.exists() else b''
        if sha(data[name]) != want: bad.append(name)
    if bad: sys.exit('來源檔不符，停止匯入：' + '、'.join(bad))
    return data


def iphone(data):
    import pyarrow.parquet as pq
    (blob,) = data.values()
    for i, row in enumerate(pq.read_table(io.BytesIO(blob)).to_pylist()):
        yield f'{i:03d}', row['image']['bytes'], [row['text']], bool(row['is_clean'])


def metal(data):
    """annotations.txt 每行 <檔名>=<碼>|<碼>。同圖兩件內容相同時會列兩次，要照樣保留兩筆"""
    note = next(b for n, b in data.items() if n.endswith('annotations.txt')).decode()
    truth = dict(line.split('=', 1) for line in note.splitlines() if '=' in line)
    for name, blob in data.items():
        if name.endswith('.jpg'): yield pathlib.Path(name).stem, blob, truth[pathlib.Path(name).stem].split('|'), None


def convert(blob, long_side):
    """依 EXIF 轉正，再縮到長邊不超過 long_side。只縮小不放大"""
    raw = Image.open(io.BytesIO(blob))
    im = ImageOps.exif_transpose(raw).convert('RGB')
    scale = min(1, long_side / max(im.size)) if long_side else 1
    out = im if scale == 1 else im.resize([round(v * scale) for v in im.size], Image.Resampling.LANCZOS)
    return out, list(im.size), raw.getexif().get(0x0112, 1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('source', type=pathlib.Path); ap.add_argument('out', type=pathlib.Path)
    ap.add_argument('group', choices=SPEC['groups']); ap.add_argument('--long-side', type=int)
    a = ap.parse_args(); group = SPEC['groups'][a.group]
    if a.long_side is not None and group['use'] != 'dev': sys.exit('--long-side 只能用在開發組，驗收組照 photos.v1.json')
    long_side = SPEC['long_side'] if a.long_side is None else a.long_side
    if long_side is None: sys.exit('photos.v1.json 還沒決定 long_side')

    items = list({'iphone': iphone, 'metal': metal}[group['kind']](verified(a.source, group)))
    codes = [c for _, _, texts, _ in items for c in texts]
    got = {'images': len(items), 'codes': len(codes), 'contents': len(set(codes))}
    if any(got[k] != group[k] for k in got) or not all(codes): sys.exit(f'數量不符，停止匯入：{got}')

    a.out.mkdir(parents=True, exist_ok=True); rows = []
    for name, blob, texts, clean in items:
        im, size, orientation = convert(blob, long_side); buf = io.BytesIO(); im.save(buf, 'PNG'); png = buf.getvalue()
        (a.out / f'{name}.png').write_bytes(png)
        rows.append({'id': name, 'codes': texts, 'clean': clean, 'source_sha256': sha(blob), 'source_size': size,
                     'orientation': orientation, 'size': list(im.size), 'image_sha256': sha(png)})
    (a.out / 'manifest.json').write_text(json.dumps({'photos_version': SPEC['version'], 'group': a.group, 'long_side': long_side, 'images': rows}, ensure_ascii=False, indent=1))
    print(f"{a.group}：{got['images']} 張、{got['codes']} 個碼、{got['contents']} 種內容，長邊 {long_side or '原尺寸'}")


if __name__ == '__main__': main()
