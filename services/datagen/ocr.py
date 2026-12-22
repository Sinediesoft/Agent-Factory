"""PaddleOCR 對照欄（計畫 D2）：只讀 run.mjs 切好的序號圖，不參與放行。
用法：ocr.py <裁切圖資料夾> <輸出資料夾> <v5|v6>。套件另裝一個環境：paddlepaddle 3.3.1、paddleocr 3.8.0
"""
import json, os, pathlib, sys
os.environ.setdefault('PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK', 'True')
from paddleocr import TextRecognition

MODEL = {'v5': 'PP-OCRv5_server_rec', 'v6': 'PP-OCRv6_medium_rec'}
crops, out, version = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
files = sorted(str(f) for f in crops.glob('*.png'))
rec = TextRecognition(model_name=MODEL[version])
texts = {pathlib.Path(r['input_path']).stem: {'text': r['rec_text'], 'score': round(float(r['rec_score']), 4)} for r in rec.predict(files, batch_size=16)}
if len(texts) != len(files): sys.exit(f'只讀到 {len(texts)}/{len(files)} 張')
out.mkdir(parents=True, exist_ok=True)
(out / f'ocr-{version}.json').write_text(json.dumps({'model': MODEL[version], 'texts': texts}, ensure_ascii=False, indent=0))
print(MODEL[version], len(texts), '張')
