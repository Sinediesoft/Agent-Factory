// 讀值 → 報告。node services/datagen/report.mjs dev|final。只算分與排版，不解碼，可以重跑
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../vision/png.js';
import { DEFAULT_THRESHOLDS } from '../../src/recognition.js';
import { ROOT, sha256 } from './freeze.mjs';
import { PHOTOS, summarize } from './photos.mjs';
import { SETS, readImage } from './run.mjs';
import { GATES, PAIR_KINDS, interval, scoreOcr, scoreSynthetic, zeroUpper } from './score.mjs';

const pct = v => `${(v * 100).toFixed(1)}%`;
const show = r => r.n ? `${r.k}/${r.n}（${pct(r.k / r.n)}）` : '無';
const range = r => interval(r).map(pct).join('～');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');
const STYLE = { solid: '實心', dot: '點刻' }, MATERIAL = { brushed: '拉絲', ground: '研磨', edm: '放電' };
const PAIR = { wrong_piece: '整件換錯', wrong_batch: '換單或換批', confusable: '相似字元', wrong_serial: '表面號碼不同' };
const TYPE = { false_release: '誤放行', datamatrix_missed: '微碼漏讀', datamatrix_misread: '微碼錯讀', serial_missed: '序號漏讀', serial_misread: '序號錯讀' };
const PHOTO = { 'iphone-dev': 'iPhone 開發組', 'iphone-test': 'iPhone 驗收組', metal: '金屬雷雕' };

// photoRows：{ 組別: rows }；ocr：{ v5?: { model, texts }, v6?: … }；meta 是執行紀錄裡的資料
export function buildReport({ set, rows, photos: photoRows, ocr = {}, meta = {}, figure = null }) {
  const s = scoreSynthetic([...rows].sort((a, b) => (a.style === 'dot') - (b.style === 'dot'))), // 實心排前面
    photos = Object.entries(photoRows).map(([g, r]) => [g, summarize(r)]);
  const counted = photos.every(([g, p]) => p.images === PHOTOS.groups[g].images && p.all.n === PHOTOS.groups[g].codes), misread = photos.reduce((n, [, p]) => n + p.misreads.length, 0);
  const checks = [
    ['L0～L2 微碼讀對', '≥ 99%', show(s.total.datamatrix), s.gates.datamatrix],
    ['L0～L2 序號讀對', '≥ 97%', show(s.total.serial), s.gates.serial],
    ['錯件被判一致', '0', `${PAIR_KINDS.reduce((n, k) => n + s.pairs[k].released, 0)}/${PAIR_KINDS.reduce((n, k) => n + s.pairs[k].n, 0)}`, s.gates.falseRelease],
    ['實拍微碼誤讀', '0', String(misread), misread === 0],
    ['實拍全部計分', '一張不少', photos.map(([g, p]) => `${PHOTO[g]} ${p.images} 張`).join('、'), counted],
  ], passed = checks.every(c => c[3]), final = set === 'accept';
  const l2 = s.byLevel.filter(c => c.level === 'L2').reduce((a, c) => ({ k: a.k + c.datamatrix.k, n: a.n + c.datamatrix.n }), { k: 0, n: 0 });
  // 合計過關但某一格沒過的，寫進限制
  const weak = [...s.byLevel.filter(c => GATES.levels.includes(c.level)).map(c => [`${c.level} ${STYLE[c.style]}`, c]), ...s.byMaterial.map(c => [`${MATERIAL[c.material]}${STYLE[c.style]}`, c])]
    .flatMap(([name, c]) => [['微碼', c.datamatrix, GATES.datamatrix], ['序號', c.serial, GATES.serial]].filter(([, r, g]) => r.k / r.n < g).map(([what, r]) => `${name}的${what}只有 ${show(r)}`));
  const inGate = f => GATES.levels.some(l => f.id.includes(`-${l}-`)), listed = s.failures.filter(f => f.type === 'false_release' || inGate(f)), rest = s.failures.length - listed.length;
  const cell = v => v === null || v === undefined ? '讀不到' : `\`${v}\``;
  const text = `# Vision 辨識驗收報告${final ? '' : '（開發集草稿）'}

${final ? `**結果：${passed ? '通過' : '未通過'}。**` : '**這是用開發資料產生的草稿，用來檢查報告內容，不能當成驗收結果。**'} 合成影像 ${rows.length} 張、實拍 ${photos.reduce((n, [, p]) => n + p.images, 0)} 張全部計分。

${table(['項目', '門檻', '結果', '判定'], checks.map(([a, b, c, ok]) => [a, b, c, ok ? '通過' : '**未通過**']))}

這份成績分兩種證據：**微碼**有合成影像與真實照片。**序號**與**點刻微碼**只有合成影像，沒有實拍驗證。

## 合成影像

每級 200 張，實心與點刻各半。「放行」是正確的派工被判一致的張數，不設門檻。

${table(['等級', '微碼樣式', '微碼讀對', '95% 區間', '序號讀對', '95% 區間', '放行'], [...s.byLevel].sort((a, b) => a.level < b.level ? -1 : a.level > b.level ? 1 : 0).map(c => [c.level, STYLE[c.style], show(c.datamatrix), range(c.datamatrix), show(c.serial), range(c.serial), show(c.released)]))}

L0～L2 合計：微碼 ${show(s.total.datamatrix)}，95% 區間 ${range(s.total.datamatrix)}；序號 ${show(s.total.serial)}，95% 區間 ${range(s.total.serial)}；放行 ${show(s.total.released)}。

依材質（L0～L2）：

${table(['材質', '微碼樣式', '微碼讀對', '序號讀對', '放行'], s.byMaterial.map(c => [MATERIAL[c.material], STYLE[c.style], show(c.datamatrix), show(c.serial), show(c.released)]))}

## 錯件會不會放行

前兩類用 L0～L4 的正常影像換掉派工，後兩類是另外畫的 L0～L2 影像。「擋下」是判成錯件，「拒讀」是讀不到或低信心，兩者都不會放行。

${table(['類別', '配對數', '擋下', '拒讀', '誤放行', '誤放行 95% 上限'], PAIR_KINDS.map(k => { const p = s.pairs[k]; return [PAIR[k], p.n, p.caught, p.refused, p.released ? `**${p.released}**` : 0, pct(p.released ? interval({ k: p.released, n: p.n })[1] : zeroUpper(p.n))]; }))}

上限是統計上限，不代表實機零風險。同一張影像會用在前兩類各一次，兩類不是互相獨立的樣本。

## 公開實拍（只驗微碼）

以碼為單位，內容完全相同才算讀對。

${table(['組別', '照片', '讀對', '95% 區間', '清楚', '困難', '誤讀', '至少漏讀一次的內容', '比合成 L2'], photos.map(([g, p]) => [PHOTO[g], p.images, show(p.all), range(p.all), p.clean ? show(p.clean) : '沒有分', p.hard ? show(p.hard) : '沒有分', p.misreads.length, `${p.contents.missed}/${p.contents.n} 種`, `${((p.all.k / p.all.n - l2.k / l2.n) * 100).toFixed(1)} 個百分點`]))}

同一種內容會拍很多張，照片彼此相關，上面的區間偏窄。${photos.some(([, p]) => p.misreads.length) ? `\n\n誤讀：${photos.flatMap(([g, p]) => p.misreads.map(m => `${PHOTO[g]} ${m.id}`)).join('、')}` : ''}

來源：${photos.map(([g]) => `${PHOTO[g]}：${PHOTOS.groups[g].origin}`).join('；')}。照片不收進 repo。

## 對照：PaddleOCR 只讀序號

跟本專案的樣板比對讀同一塊裁切圖。微碼讀不到就沒有裁切圖，算沒讀到。「讀成派工序號」表示表面印錯，單靠這個引擎仍會放行。

${table(['引擎', 'L0～L2 序號讀對', '相似字元讀成派工序號', '號碼不同讀成派工序號'], [
    ['字型樣板（使用中）', ...(o => [show(o.serial), show(o.confusable), show(o.wrong_serial)])(scoreOcr(rows, Object.fromEntries(rows.map(r => [r.id, r.reading.ocr]))))],
    ...['v5', 'v6'].map(v => ocr[v] ? [ocr[v].model, ...(o => [show(o.serial), show(o.confusable), show(o.wrong_serial)])(scoreOcr(rows, ocr[v].texts))] : [`PaddleOCR ${v}`, '沒有跑', '沒有跑', '沒有跑'])])}

## 失敗案例

L0～L2 的失敗與全部誤放行，共 ${listed.length} 筆。${rest ? `L3、L4 另有 ${rest} 筆讀錯或漏讀，見讀值檔。` : ''}

${listed.length ? table(['影像', '類型', '應為', '讀到'], listed.map(f => [f.id, TYPE[f.type] + (f.kind ? `：${PAIR[f.kind]}` : ''), `\`${f.expected}\``, cell(f.read)])) : '沒有。'}
${figure ? `\n![失敗影像](${figure.path})\n\n圖中由左到右、由上到下：${figure.ids.join('、')}。都是合成影像。\n` : ''}
## 限制

${[
    '合成底紋與劣化由我們自己畫，分數可能高於真實金屬。',
    '序號字型只驗過專案自己的斜線零字型，其他字型讀不了。',
    '點刻微碼沒有找到授權明確的實拍資料。',
    ...weak.map(w => `合計之外，${w}，低於該項門檻。`),
    ...(rows.some(r => r.reading.datamatrix.text === null) ? ['微碼讀不到時，序號改從整張圖找，跟有微碼定位時的做法不同。'] : []),
  ].map(x => `- ${x}`).join('\n')}

## 測試條件與重跑

${table(['項目', '內容'], [
    ['判定門檻', `微碼 ${DEFAULT_THRESHOLDS.datamatrix}、序號 ${DEFAULT_THRESHOLDS.ocr}`], ['照片長邊', `${PHOTOS.long_side} 像素`],
    ['解碼時間', (ms => `中位 ${ms[ms.length >> 1]} 毫秒、P95 ${ms[Math.floor(ms.length * 0.95)]} 毫秒、最大 ${ms.at(-1)} 毫秒（6 個程序同時跑）`)(rows.map(r => r.ms).sort((a, b) => a - b))],
    ...Object.entries(meta).map(([k, v]) => [k, v])])}

重跑指令見 [services/datagen/README.md](${final ? '../services/datagen/README.md' : '../../../services/datagen/README.md'})。
`;
  return { text, passed, score: s, listed };
}

// 失敗影像縮成一半，每列 4 張，最多 12 張。誤放行排前面
function sheet(dir, manifest, ids) {
  const W = 320, H = 240, cols = Math.min(4, ids.length), out = { width: cols * W, height: Math.ceil(ids.length / 4) * H }, data = new Uint8ClampedArray(out.width * out.height * 4).fill(255);
  ids.forEach((id, i) => {
    const im = readImage(dir, manifest.get(id)), ox = i % 4 * W, oy = Math.floor(i / 4) * H;
    for (let y = 0; y < H - 4; y++) for (let x = 0; x < W - 4; x++) for (let c = 0; c < 3; c++) {
      const at = (dx, dy) => im.data[((y * 2 + dy) * im.width + x * 2 + dx) * 4 + c];
      data[((oy + y) * out.width + ox + x) * 4 + c] = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4;
    }
  });
  return encodePng({ ...out, data });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2], cfg = SETS[name], final = name === 'final', read = f => existsSync(join(ROOT, cfg.out, f)) ? JSON.parse(readFileSync(join(ROOT, cfg.out, f), 'utf8')) : undefined;
  const file = `${cfg.set}.json`, results = read(file), runs = readFileSync(join(ROOT, cfg.runs), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const mine = runs.find(r => r.event === 'finished' && r.run === results.run);
  if (!mine || mine.results !== sha256(readFileSync(join(ROOT, cfg.out, file)))) throw new Error('讀值檔跟執行紀錄不符');
  const manifest = new Map(JSON.parse(readFileSync(join(ROOT, cfg.images, 'manifest.json'), 'utf8')).map(m => [m.id, m]));
  const meta = { '執行時間': mine.at, '機器': `${cpus()[0].model}、Node ${process.version}`, '啟動次數': `${runs.filter(r => r.event === 'started').length} 次，完成 ${runs.filter(r => r.event === 'finished').length} 次`,
    ...(final && { '凍結檔': `commit \`${results.freeze_commit.slice(0, 7)}\``, '驗收種子': `\`${results.accept_seed}\`` }) };
  const input = { ...results, ocr: { v5: read('ocr-v5.json'), v6: read('ocr-v6.json') }, meta };
  const ids = [...new Set(buildReport(input).listed.sort((a, b) => (b.type === 'false_release') - (a.type === 'false_release')).map(f => f.id))].slice(0, 12);
  const png = final ? 'docs/visuals/vision-report-failures.png' : `${cfg.out}/failures.png`, md = final ? 'docs/VISION_REPORT.md' : `${cfg.out}/REPORT.md`;
  if (ids.length) writeFileSync(join(ROOT, png), sheet(join(ROOT, cfg.images), manifest, ids));
  const { text, passed } = buildReport({ ...input, figure: ids.length ? { path: final ? 'visuals/vision-report-failures.png' : 'failures.png', ids } : null });
  writeFileSync(join(ROOT, md), text);
  console.log(`${md}：${passed ? '通過' : '未通過'}`);
}
