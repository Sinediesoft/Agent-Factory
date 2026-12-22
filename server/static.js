// 前端建置檔。啟動時列出 dist 裡的檔案，只提供清單上的路徑，所以沒有路徑穿越的問題；其他路徑交給下一個處理。
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.webm': 'video/webm',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

export function staticFiles(dist) {
  const files = new Map();
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const file = join(entry.parentPath, entry.name);
    files.set('/' + relative(dist, file).split(sep).join('/'), { file, size: statSync(file).size });
  }
  if (!files.has('/index.html')) throw new Error(`${dist} 沒有 index.html，先執行 npm run build:private`);
  return async (req, res, next) => {
    let path;
    try { path = decodeURIComponent(req.url.split('?', 1)[0]); } catch { return next(); }
    const found = files.get(path === '/' ? '/index.html' : path);
    if (!found || !['GET', 'HEAD'].includes(req.method)) return next();
    // 檔名帶雜湊的才長期快取，其他每次確認，升版後不會混到舊檔
    res.writeHead(200, { 'content-type': MIME[extname(found.file)] ?? 'application/octet-stream', 'content-length': found.size,
      'cache-control': path.startsWith('/assets/') ? 'private, max-age=31536000, immutable' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    await pipeline(createReadStream(found.file), res).catch(() => {}); // 瀏覽器中途關掉
  };
}
