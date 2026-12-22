// 凍結（計畫第 6 節）：寫下正式評分用到的每個檔案雜湊。提交後才能產生驗收集與評分，任一檔案變動就拒絕。
//   node services/datagen/freeze.mjs write     寫 freeze.json，提交前請本人確認
//   node services/datagen/freeze.mjs check     核對，列出不符的檔案
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_THRESHOLDS } from '../../src/recognition.js';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const FREEZE = 'services/datagen/freeze.json', RUNS = 'services/datagen/results/runs.jsonl';
export const ACCEPT_PHOTOS = ['iphone-test', 'metal'];
export const photoManifest = group => `.local/p6/photos/${group}/manifest.json`;
// report.mjs 只排版，不在清單裡；算分的 score.mjs 在
const DATAGEN = ['spec.v1.json', 'plan.mjs', 'render.py', 'check.py', 'requirements.txt', 'photos.v1.json', 'photos.py', 'photos.mjs', 'score.mjs', 'freeze.mjs', 'run.mjs', 'ocr.py'];
const FIXED = ['src/recognition.js', 'src/workpiece-marking.js', 'public/fonts/barlow-condensed-bold-latin.woff2',
  'services/vision/decode.js', 'services/vision/enhance.js', 'services/vision/serial.js', 'services/vision/png.js',
  ...DATAGEN.map(f => `services/datagen/${f}`),
  'node_modules/zxing-wasm/package.json', 'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm', 'node_modules/zxing-wasm/dist/writer/zxing_writer.wasm'];

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const frozenFiles = root => [...FIXED, ...readdirSync(join(root, 'services/vision/glyphs')).filter(f => !f.startsWith('.')).sort().map(f => `services/vision/glyphs/${f}`)];
const hashOf = (root, file) => existsSync(join(root, file)) ? sha256(readFileSync(join(root, file))) : null;
const hashes = (root, files) => Object.fromEntries(files.map(f => [f, hashOf(root, f)]));

export function makeFreeze(root = ROOT) {
  const spec = JSON.parse(readFileSync(join(root, 'services/datagen/spec.v1.json'), 'utf8')), photos = JSON.parse(readFileSync(join(root, 'services/datagen/photos.v1.json'), 'utf8'));
  const files = hashes(root, frozenFiles(root)), manifests = hashes(root, ACCEPT_PHOTOS.map(photoManifest));
  const missing = Object.entries({ ...files, ...manifests }).filter(([, h]) => !h).map(([f]) => f);
  if (missing.length) throw new Error(`缺檔，不能凍結：${missing.join('、')}`);
  return { version: 1, accept_seed: spec.seeds.accept, spec_version: spec.version, thresholds: DEFAULT_THRESHOLDS, photo_long_side: photos.long_side, files, photo_manifests: manifests };
}

// 回不符的檔案。凍結後新增或刪掉的樣板也算
export function changedFiles(freeze, root = ROOT) {
  const now = hashes(root, [...new Set([...Object.keys(freeze.files), ...frozenFiles(root), ...Object.keys(freeze.photo_manifests)])]), want = { ...freeze.files, ...freeze.photo_manifests };
  return Object.keys(now).filter(f => now[f] === null || now[f] !== want[f]);
}

const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
// 凍結檔要已提交而且沒再改過，檔案全部相符。回 { freeze, hash, commit, committedAt }
export function assertFrozen(root = ROOT) {
  if (!existsSync(join(root, FREEZE))) throw new Error('還沒有凍結檔，不能碰驗收資料（計畫第 6 節）');
  const text = readFileSync(join(root, FREEZE), 'utf8');
  let committed = null;
  try { committed = git(root, 'show', `HEAD:${FREEZE}`); } catch { /* 還沒提交 */ }
  if (committed !== text.trim()) throw new Error('凍結檔還沒提交，或提交後改過');
  const freeze = JSON.parse(text), bad = changedFiles(freeze, root);
  if (bad.length) throw new Error(`跟凍結檔不符，拒絕執行：${bad.join('、')}`);
  const [commit, committedAt] = git(root, 'log', '-1', '--format=%H %cI', '--', FREEZE).split(' ');
  return { freeze, hash: sha256(text), commit, committedAt };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'write') {
    const next = makeFreeze(), used = existsSync(join(ROOT, RUNS)) ? readFileSync(join(ROOT, RUNS), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    if (used.some(r => r.accept_seed === next.accept_seed && r.event === 'finished')) throw new Error(`種子 ${next.accept_seed} 已經評過分，要換新種子才能重新凍結`);
    writeFileSync(join(ROOT, FREEZE), JSON.stringify(next, null, 1) + '\n');
    console.log(`已寫入 ${FREEZE}：${Object.keys(next.files).length} 個檔案、${ACCEPT_PHOTOS.length} 份照片清單。提交後才生效`);
  } else { const { commit, committedAt } = assertFrozen(); console.log(`凍結檔相符，提交於 ${committedAt}（${commit.slice(0, 7)}）`); }
}
