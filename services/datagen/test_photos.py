"""photos.py 的檢查：.local/p6/venv/bin/python services/datagen/test_photos.py。用自己畫的小圖，不讀公開照片。"""
import hashlib, io, json, pathlib, subprocess, sys, tempfile, unittest
from PIL import Image
import photos

HERE = pathlib.Path(__file__).parent


def jpeg(size, orientation=None):
    """左上角四分之一是紅色，其餘白色"""
    im = Image.new('RGB', size, 'white'); im.paste('red', (0, 0, size[0] // 2, size[1] // 2)); exif = Image.Exif()
    if orientation: exif[0x0112] = orientation
    b = io.BytesIO(); im.save(b, 'JPEG', exif=exif, quality=95); return b.getvalue()


class Photos(unittest.TestCase):
    def test_orientation_and_shrink_only(self):
        red = lambda im, x, y: im.getpixel((int(im.width * x), int(im.height * y)))[1] < 128
        for orientation, size, corner in ((None, (400, 200), (.2, .2)), (3, (400, 200), (.8, .8)), (6, (200, 400), (.8, .2)), (8, (200, 400), (.2, .8))):
            im, source, seen = photos.convert(jpeg((800, 400), orientation), 400)
            self.assertEqual((im.size, seen), (size, orientation or 1))
            self.assertTrue(red(im, *corner)); self.assertEqual(sum(red(im, x, y) for x in (.2, .8) for y in (.2, .8)), 1)
        self.assertEqual(photos.convert(jpeg((300, 200)), 400)[0].size, (300, 200))

    def test_same_content_twice_is_kept(self):
        rows = list(photos.metal({'m/a.jpg': b'1', 'm/annotations.txt': b'a=X|Y|Y\nother=Z\n'}))
        self.assertEqual(rows, [('a', b'1', ['X', 'Y', 'Y'], None)])

    def run_copy(self, change, group='metal', *extra):
        """用副本跑整支程式，規格換成兩張小圖"""
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp); src = tmp / 'src/m'; src.mkdir(parents=True)
            (src / 'a.jpg').write_bytes(jpeg((800, 400))); (src / 'annotations.txt').write_text('a=X|Y|Y\n')
            spec = {'version': 1, 'long_side': 400, 'groups': {'metal': {'use': 'accept', 'kind': 'metal', 'images': 1, 'codes': 3, 'contents': 2,
                    'files': {f'm/{f.name}': hashlib.sha256(f.read_bytes()).hexdigest() for f in src.iterdir()}}}}
            change(src, spec['groups']['metal'])
            (tmp / 'photos.v1.json').write_text(json.dumps(spec)); (tmp / 'photos.py').write_text((HERE / 'photos.py').read_text())
            r = subprocess.run([sys.executable, tmp / 'photos.py', tmp / 'src', tmp / 'out', group, *extra], capture_output=True, text=True)
            return r.returncode, r.stderr, sorted(f.name for f in (tmp / 'out').glob('*'))

    def test_stops_without_output_when_sources_differ(self):
        self.assertEqual(self.run_copy(lambda s, g: None), (0, '', ['a.png', 'manifest.json']))
        code, err, out = self.run_copy(lambda s, g: (s / 'a.jpg').write_bytes(b'changed'))
        self.assertTrue(code and 'm/a.jpg' in err and not out)
        code, err, out = self.run_copy(lambda s, g: (s / 'a.jpg').unlink())
        self.assertTrue(code and 'm/a.jpg' in err and not out)
        code, err, out = self.run_copy(lambda s, g: g.update(codes=4))
        self.assertTrue(code and '數量不符' in err and not out)

    def test_acceptance_size_cannot_be_overridden(self):
        code, err, out = self.run_copy(lambda s, g: None, 'metal', '--long-side', '800')
        self.assertTrue(code and '開發組' in err and not out)


if __name__ == '__main__': unittest.main()
