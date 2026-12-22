// P6 評分執行：解碼 → 存讀值。算分在 score.mjs，報告在 report.mjs。
//   node services/datagen/run.mjs dev      開發集，結果放 .local/p6/report/，可以一直重跑
//   node services/datagen/run.mjs final    驗收集，結果放 services/datagen/results/。要先凍結，成功一次就不再跑
// 每次啟動先在 runs.jsonl 追加一列 started，結束再追加 finished 或 failed。只有 started 的就是中途當掉。
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecoder } from '../vision/decode.js';
import { decodePng, encodePng } from '../vision/png.js';
import { serialCrop } from '../vision/serial.js';
import { ACCEPT_PHOTOS, ROOT, RUNS, assertFrozen, sha256 } from './freeze.mjs';
import { scoreGroup } from './photos.mjs';
import { entries } from './plan.mjs';

const SHARDS = 6, SELF = fileURLToPath(import.meta.url);
export const SETS = {
  dev: { set: 'dev', photos: ['iphone-dev'], images: '.local/p6/dev', out: '.local/p6/report', runs: '.local/p6/report/runs.jsonl', crops: '.local/p6/report/crops' },
  final: { set: 'accept', photos: ACCEPT_PHOTOS, images: '.local/p6/accept', out: 'services/datagen/results', runs: RUNS, crops: '.local/p6/accept-crops' },
};
const readRuns = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

// 清單要跟 plan.mjs 重算的正解逐筆相同：少一張、多一張、改正解都不行
export function checkManifest(manifest, set, frozen) {
  const want = entries(set, { frozen });
  const bad = want.filter((t, i) => { const { params, image_sha256, ...truth } = manifest[i] ?? {}; return JSON.stringify(truth, Object.keys(t).sort()) !== JSON.stringify(t, Object.keys(t).sort()); });
  if (manifest.length !== want.length || bad.length) throw new Error(`正解清單跟計畫不符：${manifest.length}/${want.length} 張，${bad.length} 張不同`);
}

export function readImage(dir, m) {
  const png = readFileSync(join(dir, `${m.id}.png`));
  if (sha256(png) !== m.image_sha256) throw new Error(`影像雜湊不符：${m.id}`);
  return decodePng(png);
}

// 同一份正式資料只能成功一次；當掉重跑時，驗收集必須還是同一批影像
export function assertMayRun(runs, { freeze, manifest }) {
  if (runs.some(r => r.event === 'finished')) throw new Error('正式結果已經跑過，不能重跑（計畫第 6 節第 4 點）');
  if (runs.some(r => r.event === 'started' && (r.freeze !== freeze || r.manifest !== manifest))) throw new Error('凍結檔或驗收影像跟前一次啟動不同，拒絕執行');
}

async function shard(name, index) {
  const cfg = SETS[name], frozen = name === 'final', dir = join(ROOT, cfg.images), rows = [], photos = {};
  if (frozen) assertFrozen();
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), decoder = await createDecoder();
  for (let i = index; i < manifest.length; i += SHARDS) {
    const { params, image_sha256, spec_version, set, ...truth } = manifest[i], image = readImage(dir, manifest[i]), began = performance.now();
    const { datamatrix: dm, ocr } = await decoder.read(image), ms = Math.round(performance.now() - began);
    rows.push({ ...truth, reading: { datamatrix: { text: dm.text, confidence: dm.confidence, via: dm.via }, ocr: { text: ocr.text, confidence: ocr.confidence } }, ms });
    if (dm.box) writeFileSync(join(ROOT, cfg.crops, `${truth.id}.png`), encodePng(serialCrop(image, dm.box).image)); // 給 ocr.py 讀，跟樣板比對用同一塊
  }
  for (const g of cfg.photos) photos[g] = await scoreGroup(join(ROOT, `.local/p6/photos/${g}`), { shard: index, shards: SHARDS, frozen });
  return { rows, photos };
}

async function main(name) {
  const cfg = SETS[name], final = name === 'final';
  if (!cfg) throw new Error('用法：run.mjs dev|final');
  const frozen = final ? assertFrozen() : null, text = readFileSync(join(ROOT, cfg.images, 'manifest.json'), 'utf8'), runs = join(ROOT, cfg.runs);
  const facts = { run: randomUUID(), set: cfg.set, freeze: frozen?.hash ?? null, freeze_commit: frozen?.commit ?? null, accept_seed: frozen?.freeze.accept_seed ?? null, manifest: sha256(text) };
  if (final) assertMayRun(readRuns(runs), facts);
  checkManifest(JSON.parse(text), cfg.set, final);
  mkdirSync(join(ROOT, cfg.out), { recursive: true }); mkdirSync(join(ROOT, cfg.crops), { recursive: true });
  const log = (event, more = {}) => appendFileSync(runs, JSON.stringify({ event, at: new Date().toISOString(), ...facts, ...more }) + '\n');
  log('started');
  try {
    const parts = await Promise.all(Array.from({ length: SHARDS }, (_, i) => new Promise((ok, no) => {
      const child = fork(SELF, [], { env: { ...process.env, P6_SHARD: `${name}:${i}` } }); let got;
      child.on('message', m => { got = m; }); child.on('exit', code => got && !code ? ok(got) : no(new Error(`第 ${i} 份解碼失敗`)));
    })));
    const byId = (a, b) => a.id < b.id ? -1 : 1, rows = parts.flatMap(p => p.rows).sort(byId);
    if (rows.length !== JSON.parse(text).length) throw new Error('讀值張數不足');
    const photos = Object.fromEntries(cfg.photos.map(g => [g, parts.flatMap(p => p.photos[g]).sort(byId)]));
    const out = JSON.stringify({ ...facts, at: new Date().toISOString(), rows, photos }).replaceAll('{"id"', '\n{"id"') + '\n';
    writeFileSync(join(ROOT, cfg.out, `${cfg.set}.json`), out);
    log('finished', { results: sha256(out) });
    console.log(`${cfg.set}：${rows.length} 張合成、${cfg.photos.map(g => `${photos[g].length} 張 ${g}`).join('、')}，讀值在 ${cfg.out}/${cfg.set}.json`);
  } catch (e) { log('failed', { error: String(e.message) }); throw e; }
}

if (process.argv[1] === SELF) {
  if (process.env.P6_SHARD && process.send) { const [name, i] = process.env.P6_SHARD.split(':'); process.send(await shard(name, +i), () => process.exit(0)); }
  else await main(process.argv[2]);
}
