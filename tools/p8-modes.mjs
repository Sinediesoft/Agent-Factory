// P8-2A 三種模式的瀏覽器驗收，由 P7 本機 T01 的 t01-modes.mjs 整理而來。
// 只用這支檔案所在的副本：程式、node_modules、public 資產都從同一份讀，兩種建置在本次的輸出資料夾重做。
//   node tools/p8-modes.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--gl metal|swiftshader] [--sha <版本>] [--only pages,dev,private]
//   pages    dist 掛在 /Agent-Factory/ 底下的靜態伺服器，等於 GitHub Pages；後端呼叫要是 0
//   dev      副本裡跑 Vite（npm run dev 同一支），接假 Hermes；資料寫在副本的 .local/，跑完移到輸出資料夾
//   private  私有建置跑真的 server/index.js（private-stage.mjs），假 Hermes
// 每個模式走 A～E、回放、編輯，另開 4 頁，記下請求、資產、例外與 console 錯誤；畫面與請求清單存在 <out>/<模式>/。
// 該有哪些檢查寫在 EXPECTED。缺模式（--only 跳過的也算）、空集合、少檢查、執行例外或任一不過都非零退出，結果在 <out>/report.json。
// 副本不是 git 工作樹時要用 --sha 註明版本。副本裡有個人環境檔或舊資料（.env*、.local/、mes.config.json…）、
// node_modules 連到副本外、或 9381／9382／5291 埠有人占著就不跑。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { openCdp } from '../server/capture.js';
import { fakeHermes, launchChrome, listen, openStage, quitChrome, sleep, until } from './private-stage.mjs';

const ROOT = realpathSync(new URL('..', import.meta.url));
const VITE = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const PORTS = { chrome: 9381, capture: 9382, vite: 5291 };
const CAPTURE_GL = 'swiftshader'; // 取像瀏覽器跟 deploy/capture.Dockerfile 一樣用軟體繪圖
const MODELS = ['cmm', 'cnc', 'cnc-l01-shell', 'edm', 'grind', 'robot', 'track', 'wire'];
const OTHER_PAGES = ['studio.html', 'app.html', 'factory-agent-proposal.html', 'fanuc-layout-proposal.html'];
// 開發工具（window.agentFactory、匯出鈕）只有 dev 有。情境列只有私有服務清空（app.js 的 scenarios），Pages 留著是本機展示、不打後端
const TOOLS = { pages: { agentFactory: 'undefined', scenarios: true, export: false }, dev: { agentFactory: 'object', scenarios: true, export: true },
  private: { agentFactory: 'undefined', scenarios: false, export: false } };
const PERSONAL = ['.local', '.local-comfy', 'mes.config.json', 'deploy/factory.env', 'deploy/backups'];
const BACKEND = /^\/(Agent-Factory\/)?(hermes|production|vision|evidence|api|factory)(\/|$)/;
const VITE_DEV = /^\/(@vite|@fs|@id|node_modules|src)\//;
const HERMES_PATHS = /^\/factory\/(queue|conversations|runs)([/?]|$)/;

const COMMON = ['建置與伺服器就緒', '3D 模型就緒', '資產：8 個 GLB、字型、ZXing WASM 都 200', 'A～E 五頁都切得到', '回放：按開始後進度前進',
  '編輯：進得去也出得來', '開發工具與模式相符', '控制台沒有例外、console 錯誤或失敗的請求', ...OTHER_PAGES.map(file => `${file} 開得起來、沒有例外`), '沒有打到其他來源'];
const RELAY = 'Hermes 走假的、每個請求都有簽章、沒有同步';
export const EXPECTED = {
  pages: [...COMMON, '後端呼叫 0 次（瀏覽器與伺服器兩邊都算）', '資產都在 /Agent-Factory/ 底下，沒有 Vite 開發路徑'],
  dev: [...COMMON, '是 Vite 開發伺服器（/@vite/client）', RELAY, '資料寫在候選副本，跑完移到輸出資料夾'],
  private: [...COMMON, '請求都經私有服務', RELAY, '沒有開發專用路徑、沒有 Vite 開發路徑'],
  copy: ['候選副本跑前跑後內容相同'],
};

// results：{ 群組: { checks: [{ name, ok }], error } }。全部群組都在、每組至少一項、預期的檢查都有記到且都過、沒有例外，才算通過
export function verdict(results, { expected = EXPECTED, error = null } = {}) {
  const problems = [];
  if (error) problems.push(`執行例外：${String(error).split('\n')[0]}`);
  if (!Object.keys(expected).length) problems.push('預期清單是空的');
  for (const [group, names] of Object.entries(expected)) {
    const got = results[group];
    if (!names.length) problems.push(`${group} 的預期清單是空的`);
    if (!got) { problems.push(`缺 ${group}`); continue; }
    if (got.error) problems.push(`${group} 執行例外：${String(got.error).split('\n')[0]}`);
    if (!got.checks.length) problems.push(`${group} 沒有任何檢查`);
    const recorded = new Set(got.checks.map(c => c.name));
    for (const name of names) if (!recorded.has(name)) problems.push(`${group} 缺檢查：${name}`);
    for (const c of got.checks) {
      if (!names.includes(c.name)) problems.push(`${group} 有未登記的檢查：${c.name}`);
      if (!c.ok) problems.push(`${group} 不過：${c.name}`);
    }
  }
  for (const group of Object.keys(results)) if (!expected[group]) problems.push(`未知的群組 ${group}`);
  return { ok: !problems.length, problems };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha256 = data => createHash('sha256').update(data).digest('hex');
const path = url => new URL(url).pathname;
const describe = failure => String(failure?.stack ?? failure);
const inside = p => p === ROOT || p.startsWith(ROOT + sep);
// 子程序只拿 PATH、時區和輸出資料夾裡的 HOME，不帶個人的 HERMES_*、MES_*、FACTORY_*
const childEnv = out => ({ PATH: process.env.PATH, HOME: join(out, 'home'), ...(process.env.TZ && { TZ: process.env.TZ }) });
const portFree = port => new Promise(done => {
  const probe = createServer();
  probe.once('error', () => done(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
});

// 副本內容指紋：node_modules、.git、舊建置以外每個檔案的路徑與內容
function fingerprint(root) {
  const skip = new Set(['node_modules', '.git', 'dist', 'dist-private']), files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if ((dir === root && skip.has(entry.name)) || entry.name === '.DS_Store') continue;
      if (entry.isDirectory()) walk(full); else if (entry.isFile()) files.push(relative(root, full));
    }
  };
  walk(root);
  files.sort();
  return { files: files.length, sha256: sha256(files.map(f => `${f}\0${sha256(readFileSync(join(root, f)))}`).join('\n')) };
}

function gitState(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== root) return null; // 副本放在別的 repo 底下時，那個 SHA 不是副本的
    return { sha: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean) };
  } catch { return null; }
}

// 還不存在的路徑，換成最近一層存在的上層的實際路徑再接回去
function real(p) {
  const rest = [];
  while (!existsSync(p)) { rest.unshift(basename(p)); p = dirname(p); }
  return join(realpathSync(p), ...rest);
}

// 先定輸出資料夾，之後的失敗都寫得進報告
function prepareOut(opt) {
  if (!opt.chrome || !opt.out) throw new Error('用法：node tools/p8-modes.mjs --chrome <chrome-headless-shell> --out <空資料夾>');
  const out = real(resolve(opt.out));
  if (inside(out)) throw new Error('輸出資料夾不能放在候選副本裡');
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} 不是空的`);
  mkdirSync(join(out, 'home'), { recursive: true });
  return out;
}

// 回傳這次跑的是哪一版：git 工作樹讀 HEAD 與未提交的檔，不是的話只能記 --sha 註明的（不驗證）
async function preflight(opt, chosen) {
  try { accessSync(resolve(opt.chrome), constants.X_OK); } catch { throw new Error(`瀏覽器不能執行：${opt.chrome}`); }
  const unknown = chosen.filter(m => !TOOLS[m]);
  if (unknown.length) throw new Error(`沒有這些模式：${unknown.join('、')}`);
  if (new Set(chosen).size !== chosen.length) throw new Error(`--only 有重複的模式：${chosen.join(',')}`);
  if (!existsSync(VITE)) throw new Error('副本裡沒有 node_modules/vite，先在副本根目錄 npm ci');
  if (!inside(realpathSync(join(ROOT, 'node_modules')))) throw new Error('node_modules 連到副本外面，在副本根目錄重新 npm ci');
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')).packages;
  const drift = ['vite', 'three', 'zxing-wasm'].filter(n => installed(n) !== lock[`node_modules/${n}`]?.version);
  if (drift.length) throw new Error(`node_modules 跟 package-lock.json 不一致：${drift.join('、')}，在副本根目錄重新 npm ci`);
  const personal = [...PERSONAL.filter(p => existsSync(join(ROOT, p))), ...readdirSync(ROOT).filter(n => /^\.env(\..+)?$/.test(n) && n !== '.env.example')];
  if (personal.length) throw new Error(`副本裡有個人環境檔或舊資料，不跑：${personal.join('、')}`);
  const busy = [];
  for (const [name, port] of Object.entries(PORTS)) if (!await portFree(port)) busy.push(`${name} ${port}`);
  if (busy.length) throw new Error(`埠有人占著，可能是另一輪還在跑：${busy.join('、')}`);
  const git = gitState(ROOT);
  if (git && opt.sha && !git.sha.startsWith(opt.sha)) throw new Error(`--sha ${opt.sha} 跟副本的 HEAD ${git.sha} 不同`);
  if (!git && !opt.sha) throw new Error('副本不是 git 工作樹，用 --sha 註明是哪一版');
  return git ? { sha: git.sha, dirty: git.dirty, from: 'git' } : { sha: opt.sha, dirty: null, from: '--sha（未驗證）' };
}

const installed = name => JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;

function environment(chrome, opt, version) {
  return { root: ROOT, version, node: process.version, platform: `${process.platform}-${process.arch}`,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, browser: chrome.Browser, gl: opt.gl, captureGl: CAPTURE_GL,
    lockfile: sha256(readFileSync(join(ROOT, 'package-lock.json'))), packages: Object.fromEntries(['vite', 'three', 'zxing-wasm'].map(n => [n, installed(n)])) };
}

function build(out, args, dest) {
  const run = spawnSync(process.execPath, [VITE, 'build', ...args, '--outDir', dest, '--emptyOutDir'], { cwd: ROOT, env: childEnv(out), encoding: 'utf8', timeout: 180_000 });
  writeFileSync(`${dest}.log`, `${run.stdout ?? ''}${run.stderr ?? ''}${run.error ? `\n${run.error.message}` : ''}`);
  return { ok: run.status === 0 && existsSync(join(dest, 'index.html')), status: run.status, signal: run.signal };
}

// 開發伺服器把資料寫在 <副本>/.local（src/dev-server.js 寫死）。前置檢查確定跑前沒有，看到的都是這次寫的，整包移到輸出資料夾
function rescueDevData(dir) {
  const data = join(ROOT, '.local');
  if (!existsSync(data)) return;
  mkdirSync(dir, { recursive: true });
  try { renameSync(data, join(dir, 'data')); } catch { cpSync(data, join(dir, 'data'), { recursive: true }); rmSync(data, { recursive: true }); }
}

// 每個分頁自己一個瀏覽器環境（儲存空間分開），記下例外、console 錯誤與每個請求的結果
async function openPage(link, url, dir) {
  const { browserContextId } = await link.send('Target.createBrowserContext');
  const { targetId } = await link.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => link.send(method, params, sessionId), errors = [], consoleErrors = [], requests = new Map();
  link.on(m => {
    if (m.sessionId !== sessionId) return;
    const p = m.params;
    if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true });
    if (m.method === 'Runtime.exceptionThrown') errors.push(p.exceptionDetails.exception?.description?.split('\n')[0] ?? p.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') consoleErrors.push(p.args.map(a => a.value ?? a.description ?? '').join(' ').split('\n')[0]);
    if (m.method === 'Log.entryAdded' && p.entry.level === 'error') consoleErrors.push(`${p.entry.text} ${p.entry.url ?? ''}`.trim());
    if (m.method === 'Network.requestWillBeSent') requests.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type });
    if (m.method === 'Network.responseReceived' && requests.has(p.requestId)) Object.assign(requests.get(p.requestId), { status: p.response.status, mime: p.response.mimeType });
    if (m.method === 'Network.loadingFailed' && requests.has(p.requestId)) Object.assign(requests.get(p.requestId), { failed: p.errorText, canceled: p.canceled });
  });
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Log.enable');
  await send('Page.navigate', { url });
  const run = async (fn, ...args) => {
    const { result, exceptionDetails: bad } = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (bad) throw new Error(bad.exception?.description ?? bad.text);
    return result.value;
  };
  return { run, errors, consoleErrors, requests: () => [...requests.values()], close: () => link.send('Target.disposeBrowserContext', { browserContextId }),
    shot: async file => writeFileSync(join(dir, file), Buffer.from((await send('Page.captureScreenshot', { format: 'jpeg', quality: 75 })).data, 'base64')) };
}

const failedRequests = requests => requests.filter(r => (r.failed && !r.canceled) || r.status >= 400).map(r => `${r.method} ${path(r.url)} ${r.status ?? r.failed}`);
const ASSETS = [...MODELS.map(m => [`${m}.glb`, new RegExp(`/models/${m}\\.glb$`)]), ['字型', /\/fonts\/barlow-condensed-bold-latin\.woff2$/], ['ZXing WASM', /zxing_writer[^/]*\.wasm$/]];

// 控制台走一遍：模型、資產、A～E、回放、編輯、工具，再開其他 4 頁。extra(page) 給各模式在控制台頁上多做一件事。回傳同來源的全部請求
async function walk({ link, check, dir, group }, origin, base, mode, extra) {
  const page = await openPage(link, `${origin}${base}index.html`, dir);
  // 線割狀態列離開「載入模組中」就是主模型那批有結果了（成功或失敗）；CNC 外殼在那之後才載
  const settled = await until('3D 模型', () => page.run(() => document.readyState === 'complete'
    && !/載入模組中/.test(document.getElementById('wire-status')?.textContent ?? '載入模組中')).catch(() => false), 90).then(() => true, () => false);
  await until('模型請求', () => page.run(() => /載入失敗/.test(document.querySelector('.scene-overlay span')?.textContent ?? '')).catch(() => false)
    .then(failed => failed || MODELS.every(m => page.requests().some(r => path(r.url).endsWith(`/models/${m}.glb`) && (r.status || r.failed)))), 30).catch(() => {});
  await sleep(1000);
  const scene = await page.run(() => ({ wire: document.getElementById('wire-status')?.textContent, overlay: document.querySelector('.scene-overlay span')?.textContent }));
  const loadErrors = page.consoleErrors.filter(e => /load failed/i.test(e));
  check('3D 模型就緒', settled && !/載入失敗/.test(scene.overlay) && !loadErrors.length, { ...scene, loadErrors });
  // 缺檔時 Vite 開發伺服器回 200 的首頁 HTML，只看狀態碼會被騙，所以內容也不能是 HTML
  const assets = Object.fromEntries(ASSETS.map(([name, re]) => [name, page.requests().filter(r => re.test(path(r.url)))
    .map(r => ({ status: r.status ?? r.failed ?? 'pending', mime: r.mime ?? null }))]));
  check('資產：8 個 GLB、字型、ZXing WASM 都 200', Object.values(assets).every(s => s.length && s.every(v => (v.status === 200 || v.status === 304) && !/html/.test(v.mime ?? 'html'))), assets);
  group.renderer = await page.run(() => {
    const gl = document.createElement('canvas').getContext('webgl2'), info = gl?.getExtension('WEBGL_debug_renderer_info');
    return gl ? gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : null;
  });
  const seen = {};
  for (const v of ['A', 'B', 'C', 'D', 'E']) {
    seen[v] = await page.run(view => { document.querySelector(`.main-nav [data-view=${view}]`).click();
      return new Promise(done => requestAnimationFrame(() => setTimeout(() => done(document.body.dataset.view), 300))); }, v);
    await page.shot(`${v}.jpg`);
  }
  check('A～E 五頁都切得到', Object.entries(seen).every(([v, got]) => got === v), seen);
  await page.run(() => document.querySelector('.main-nav [data-view=A]').click());
  const play = await page.run(async () => {
    const btn = document.getElementById('play-btn'); if (!btn || btn.disabled) return { clicked: false, text: btn?.textContent };
    btn.click(); const t0 = performance.now(), gauge = () => Number(document.getElementById('playback-gauge').getAttribute('aria-valuenow'));
    while (performance.now() - t0 < 8000 && !(gauge() > 0)) await new Promise(r => setTimeout(r, 200));
    return { clicked: true, gauge: gauge() };
  });
  check('回放：按開始後進度前進', play.clicked && play.gauge > 0, play);
  await page.shot('playback.jpg');
  await page.run(() => { const b = document.getElementById('play-btn'); if (/暫停|停止|⏸/.test(b.textContent)) b.click(); });
  const edit = await page.run(async () => {
    document.getElementById('reset-btn')?.click();
    await new Promise(r => setTimeout(r, 300));
    const btn = document.getElementById('edit-mode-btn'); if (btn.disabled) return { enabled: false };
    btn.click(); await new Promise(r => setTimeout(r, 400));
    const on = btn.getAttribute('aria-pressed'); btn.click(); await new Promise(r => setTimeout(r, 300));
    return { enabled: true, on, off: btn.getAttribute('aria-pressed') };
  });
  check('編輯：進得去也出得來', edit.enabled && edit.on === 'true' && edit.off === 'false', edit);
  // 元素不見了記成 missing，不會被當成「沒顯示」或「顯示中」
  const tools = await page.run(() => {
    const scenarios = document.getElementById('production-scenario'), exporter = document.getElementById('showcase-export');
    return { agentFactory: typeof window.agentFactory, scenarios: scenarios ? scenarios.children.length > 0 : 'missing', export: exporter ? !exporter.hidden : 'missing' };
  });
  check('開發工具與模式相符', same(tools, TOOLS[mode]), { seen: tools, want: TOOLS[mode] });
  await extra?.(page);
  await sleep(1500);
  check('控制台沒有例外、console 錯誤或失敗的請求', !page.errors.length && !page.consoleErrors.length && !failedRequests(page.requests()).length,
    { errors: page.errors, console: page.consoleErrors, failed: failedRequests(page.requests()) });
  const all = page.requests().map(r => ({ page: 'index.html', ...r }));
  await page.close();
  for (const file of OTHER_PAGES) {
    const other = await openPage(link, `${origin}${base}${file}`, dir);
    const ok = await until(file, () => other.run(() => document.readyState === 'complete').catch(() => false), 30).then(() => true, () => false);
    await sleep(2500);
    const title = await other.run(() => document.title);
    await other.shot(`${file.replace('.html', '')}.jpg`);
    // 控制台分頁關了但租約還沒到期，後開的控制台拿到 409 control_held 是設計好的，只容許這一種，而且畫面要轉唯讀
    const held = other.requests().filter(r => r.method === 'POST' && path(r.url) === '/production/control' && r.status === 409);
    const control = held.length ? await other.run(() => document.getElementById('production-control')?.textContent ?? '') : null;
    const failed = failedRequests(other.requests().filter(r => !held.includes(r)));
    const logged = other.consoleErrors.filter(e => !(held.length && /status of 409 .*\/production\/control$/.test(e)));
    check(`${file} 開得起來、沒有例外`, ok && title && !other.errors.length && !failed.length && !logged.length && (!held.length || /唯讀/.test(control)),
      { title, errors: other.errors, console: logged, failed, control });
    all.push(...other.requests().map(r => ({ page: file, ...r })));
    await other.close();
  }
  writeFileSync(join(dir, 'requests.json'), JSON.stringify(all.map(r => ({ page: r.page, method: r.method, url: r.url, type: r.type, status: r.status ?? null, mime: r.mime ?? null,
    ...(r.failed && { failed: r.failed, canceled: r.canceled }) })), null, 1));
  // 其他 127.0.0.1 埠上的服務（另開的 dev、私有服務）回得了 200，只看失敗的請求抓不到，所以來源不同就算
  const foreign = all.filter(r => /^https?:/.test(r.url) && new URL(r.url).origin !== origin).map(r => `${r.page} ${r.method} ${r.url}`);
  check('沒有打到其他來源', !foreign.length, foreign);
  return all.filter(r => r.url.startsWith(origin));
}

// 經前端的 /hermes 代理問一次佇列
const askQueue = page => page.run(async () => { const r = await fetch('/hermes/queue'); return { status: r.status, body: await r.json().catch(() => null) }; });
// 整個模式跑完再看：要回到假 Hermes、每個請求都帶簽章，假 Hermes 也沒收到同步之類的其他請求
const relayCheck = (check, relay, seen) => check(RELAY, relay?.status === 200 && relay.body?.mode === 'fifo' && seen.length > 0
  && seen.every(s => s.signed && HERMES_PATHS.test(s.path)), { relay, seen });

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.glb': 'model/gltf-binary',
  '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.webm': 'video/webm' };

const RUNNERS = {
  // GitHub Pages：只出建置結果，掛在 /Agent-Factory/；後端路徑一律 404 並記下
  async pages(ctx) {
    const { check, out } = ctx, dist = join(out, 'build', 'pages'), hits = [];
    mkdirSync(dirname(dist), { recursive: true });
    const built = build(out, [], dist);
    const server = createServer((req, res) => {
      const at = decodeURIComponent(req.url.split('?')[0]);
      if (BACKEND.test(at)) hits.push(`${req.method} ${at}`);
      const file = at.startsWith('/Agent-Factory/') ? join(dist, at.slice('/Agent-Factory/'.length) || 'index.html') : null;
      if (!file || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }); createReadStream(file).pipe(res);
    });
    try {
      const origin = await listen(server);
      check('建置與伺服器就緒', built.ok, built);
      if (!built.ok) throw new Error('Pages 建置失敗');
      const requests = await walk(ctx, origin, '/Agent-Factory/', 'pages');
      const backend = requests.filter(r => BACKEND.test(path(r.url))).map(r => `${r.method} ${path(r.url)}`);
      check('後端呼叫 0 次（瀏覽器與伺服器兩邊都算）', !backend.length && !hits.length, { browser: backend, server: hits });
      const outside = requests.filter(r => !path(r.url).startsWith('/Agent-Factory/') || VITE_DEV.test(path(r.url).replace('/Agent-Factory', ''))).map(r => path(r.url));
      check('資產都在 /Agent-Factory/ 底下，沒有 Vite 開發路徑', requests.length > 0 && !outside.length, { requests: requests.length, outside });
    } finally { server.closeAllConnections(); server.close(); }
  },

  // 副本裡的 Vite；資料寫在副本的 .local/production，成功或失敗都整包移到輸出資料夾
  async dev(ctx) {
    const { check, dir, out, kids } = ctx, seen = [], hermes = fakeHermes(seen), sqlite = join(ROOT, '.local', 'production', 'production.sqlite');
    const env = { ...childEnv(out), HERMES_FACTORY_URL: await listen(hermes), HERMES_FACTORY_SECRET: 'p8-modes-secret' };
    const vite = spawn(process.execPath, [VITE, '--host', '127.0.0.1', '--port', String(PORTS.vite), '--strictPort'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    kids.add(vite);
    let log = '', wrote = false; vite.stdout.on('data', c => { log += c; }); vite.stderr.on('data', c => { log += c; });
    const origin = `http://127.0.0.1:${PORTS.vite}`;
    try {
      const up = await until('Vite', () => fetch(`${origin}/`).then(r => r.ok).catch(() => false), 60).then(() => true, () => false);
      // 回應的要是這次開的 Vite：還活著，而且自己說綁在這個埠
      const ours = up && vite.exitCode === null && log.includes(`${origin}/`);
      check('建置與伺服器就緒', ours, { up, exit: vite.exitCode, log: log.slice(-300) });
      if (!ours) throw new Error('Vite 起不來，或回應的不是這次開的');
      let relay;
      const requests = await walk(ctx, origin, '/', 'dev', async page => { relay = await askQueue(page); });
      relayCheck(check, relay, seen);
      check('是 Vite 開發伺服器（/@vite/client）', requests.some(r => path(r.url) === '/@vite/client' && r.status === 200), null);
    } finally {
      await quitChrome(vite); kids.delete(vite); // 一般子程序的收尾：先 SIGTERM，3 秒沒走就 SIGKILL
      hermes.closeAllConnections(); hermes.close();
      writeFileSync(join(dir, 'vite.log'), log);
      wrote = existsSync(sqlite);
      rescueDevData(dir);
    }
    check('資料寫在候選副本，跑完移到輸出資料夾', wrote && !existsSync(join(ROOT, '.local')) && existsSync(join(dir, 'data', 'production', 'production.sqlite')), { wrote });
  },

  // 私有建置跑真的 server/index.js，前面是 Serve 替身；另一個無畫面瀏覽器當取像程序
  async private(ctx) {
    const { check, dir, out, opt, kids } = ctx, dist = join(out, 'build', 'private');
    mkdirSync(dirname(dist), { recursive: true });
    const built = build(out, ['--mode', 'private'], dist);
    if (!built.ok) { check('建置與伺服器就緒', false, built); throw new Error('私有建置失敗'); }
    const stage = await openStage({ chrome: opt.chrome, out: join(dir, 'stage'), cdpPort: PORTS.capture, gl: CAPTURE_GL, dist });
    kids.add(stage.chrome);
    try {
      const capture = stage.factory.capture.status();
      check('建置與伺服器就緒', built.ok && capture.state === 'ready', { build: built, capture });
      let relay;
      const requests = await walk(ctx, stage.front, '/', 'private', async page => { relay = await askQueue(page); });
      relayCheck(check, relay, stage.hermesSeen);
      const served = new Set(stage.requests.map(r => r.path.split('?')[0]));
      const missed = requests.map(r => path(r.url)).filter(p => !served.has(p));
      check('請求都經私有服務', requests.length > 0 && !missed.length, { requests: requests.length, missed });
      const devOnly = stage.requests.filter(r => /^\/(evidence|api|factory)\//.test(r.path) || (r.path.startsWith('/hermes/queue') && r.method === 'PUT') || VITE_DEV.test(r.path));
      check('沒有開發專用路徑、沒有 Vite 開發路徑', !devOnly.length, devOnly);
    } finally { await stage.close(); kids.delete(stage.chrome); rmSync(join(dir, 'stage', 'chrome'), { recursive: true, force: true }); }
  },
};

async function main() {
  const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, gl: { type: 'string', default: 'metal' },
    sha: { type: 'string' }, only: { type: 'string' } } });
  const chosen = opt.only ? opt.only.split(',').map(s => s.trim()).filter(Boolean) : Object.keys(TOOLS);
  const results = {}, kids = new Set(), report = { tool: 'tools/p8-modes.mjs', startedAt: new Date().toISOString(), args: opt, env: null, expected: EXPECTED, results };
  let out = null, chrome = null, link = null, error = null, checked = false;
  const finish = () => {
    report.finishedAt = new Date().toISOString();
    report.verdict = verdict(results, { error });
    if (out) writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
    for (const p of report.verdict.problems) console.log(`✗ ${p}`);
    console.log(report.verdict.ok ? '全部通過' : `沒有通過（${report.verdict.problems.length} 項問題）`);
    return report.verdict.ok ? 0 : 1;
  };
  // 卡住（CDP 沒回、頁面掛住）或被中斷：收掉子程序、把開發資料移出副本、寫報告、非零退出
  const abort = reason => {
    error = reason;
    for (const kid of kids) kid.kill('SIGKILL');
    if (checked) rescueDevData(join(out, 'dev'));
    process.exit(finish());
  };
  const watchdog = setTimeout(() => abort('整支超過 15 分鐘沒跑完'), 15 * 60_000);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort(`被 ${signal} 中斷`));
  const recorder = (label, group) => (name, ok, seen = null) => {
    group.checks.push({ name, ok: Boolean(ok), seen });
    console.log(`${ok ? '✓' : '✗'} [${label}] ${name}${ok ? '' : ` ${JSON.stringify(seen)}`}`);
  };
  try {
    out = prepareOut(opt);
    const version = await preflight(opt, chosen);
    checked = true;
    if (version.dirty?.length) console.log(`! 副本有未提交的檔：${version.dirty.join('、')}`);
    const before = fingerprint(ROOT);
    chrome = launchChrome({ chrome: opt.chrome, profile: join(out, 'browser'), port: PORTS.chrome, gl: opt.gl, size: '1440,1000' });
    kids.add(chrome);
    let info;
    await until('瀏覽器', async () => (info = await fetch(`http://127.0.0.1:${PORTS.chrome}/json/version`).then(r => r.json()).catch(() => null)));
    report.env = { ...environment(info, opt, version), fingerprint: before };
    link = await openCdp(info.webSocketDebuggerUrl);
    for (const mode of chosen) {
      const group = results[mode] = { checks: [], error: null }, dir = join(out, mode);
      mkdirSync(dir, { recursive: true });
      try { await RUNNERS[mode]({ link, check: recorder(mode, group), dir, group, out, opt, kids }); } catch (failure) { group.error = describe(failure); console.error(`[${mode}]`, failure); }
    }
    const after = fingerprint(ROOT);
    recorder('copy', results.copy = { checks: [], error: null })('候選副本跑前跑後內容相同', same(before, after), { before, after });
  } catch (failure) { error = describe(failure); console.error(failure); } finally {
    link?.close();
    if (chrome) { await quitChrome(chrome); rmSync(join(out, 'browser'), { recursive: true, force: true }); }
  }
  clearTimeout(watchdog);
  process.exit(finish());
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) await main();
