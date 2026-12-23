// P7-4 的瀏覽器驗收：同一個 3D 場景與五頁資訊。跑在私有服務的本機演練環境（private-stage.mjs），另開一個操作者瀏覽器。
//   npm run build:private
//   node tools/p7-pages-check.mjs --part gates --chrome <chrome-headless-shell> --out <空資料夾>   雙臂同 tick：正常與兩站各錯件一次，逐幀存圖
//   node tools/p7-pages-check.mjs --part pages --chrome … --out …                               五頁走查、切頁保留、唯讀裝置、繪製延遲
//   [--dist <另一份建置>]  拿舊版前端跑同一套檢查，比較前後
// 兩部分各約半分鐘，互不共用資料。延遲只在 pages 單獨跑時有意義，不要跟別的工作一起跑。
// 錯件由這支在服務行程內直接建批注入，不經 HTTP；私有服務的路由照樣不收注入。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createCapture, openCdp } from '../server/capture.js';
import { runTool } from '../src/agent-tools.js';
import { equipment } from '../src/evidence.js';
import { batchInput } from '../src/plan-approval.js';
import { applyDraft, editDraft, restorePlan, switchOrder } from '../src/plan-state.js';
import { BASELINE } from '../src/scenario-readings.js';
import { launchChrome, openStage, quitChrome, sleep, until } from './private-stage.mjs';

const { values: opt } = parseArgs({ options: { part: { type: 'string' }, chrome: { type: 'string' }, out: { type: 'string' },
  gl: { type: 'string', default: 'metal' }, dist: { type: 'string' } } });
const out = resolve(opt.out), port = opt.part === 'gates' ? 9340 : 9350;
const checks = [], report = { part: opt.part, checks };
const check = (name, ok, detail = null) => { checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` ${JSON.stringify(detail)}`}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 量「前端收到批次內容」到「看得見的那一頁畫出來」。只看瀏覽器裡的 DOM 與圖片，不用產品自己的延遲樣本。
// 收到的內容換算成畫面該有的字，每一幀畫完核對；新的內容先到時，舊的跟著新的一起算完成（算出來只會偏大）。
const probe = () => {
  const real = window.fetch, waiting = [], log = window.__paints = [];
  window.__born = Math.random();
  const label = id => document.body.dataset.view === 'C' ? document.querySelector(`#blueprint [data-af-pick="${id}"]`)?.getAttribute('aria-label')
    : document.body.dataset.view === 'E' ? document.querySelector(`#wall .af-cells [data-af-pick="${id}"] strong`)?.textContent
    : document.querySelector(`.machine-status-row[data-machine="${id}"]`)?.textContent;
  const steps = () => Number.parseInt(document.body.dataset.view === 'E' ? document.querySelector('#wall [data-f=steps]')?.textContent
    : document.getElementById('metric-steps').textContent, 10);
  function shown({ run, state }) {
    const page = document.body.dataset.view, ops = run.revisions.find(r => r.revision === state.revision).operations;
    if (page === 'B') return true;
    if (page === 'D') {
      const reads = Object.values(state.operations).flatMap(o => o.recognitions).sort((a, b) => a.seq - b.seq);
      if (!reads.length) return true;
      const last = reads.at(-1), picker = document.querySelector('.qc-picker [aria-pressed=true]');
      const chip = document.querySelector(`.qc-picker button[value="${last.station}"]`), img = document.getElementById('quality-pip-img');
      const here = reads.findLast(e => e.station === picker?.value);
      const image = !here?.reading.capture || (img.getAttribute('src')?.includes(encodeURIComponent(here.reading.capture.id))
        && img.complete && img.naturalWidth > 0 && getComputedStyle(img).visibility === 'visible');
      return Boolean(chip && (chip.dataset.result === last.result || chip.dataset.result === 'pending') && image);
    }
    const inside = ops.filter(op => state.operations[op.id].trackIn && !state.operations[op.id].trackOut);
    return (page === 'C' || steps() >= state.counts.trackOut) && inside.every(op => /運行中|待出站/.test(label(op.station) ?? ''));
  }
  window.__shown = () => !window.__last || shown(window.__last);
  const look = () => {
    requestAnimationFrame(look);
    setTimeout(() => {
      if (!waiting.length || !shown(waiting.at(-1).body)) return;
      const at = performance.now();
      for (const w of waiting.splice(0)) log.push({ page: document.body.dataset.view, from: w.page, seq: w.body.state.seq, run: w.body.run.id, ms: at - w.at });
    });
  };
  requestAnimationFrame(look);
  // 背景那段不算延遲；切回前景另記第一幀畫的是不是收到的最新內容
  document.addEventListener('visibilitychange', () => {
    waiting.length = 0;
    if (document.hidden) return;
    const at = performance.now();
    requestAnimationFrame(() => setTimeout(() => { window.__back = { ms: performance.now() - at, seq: window.__last.state.seq, latest: shown(window.__last) }; }));
  });
  window.fetch = async (url, init) => {
    const res = await real(url, init);
    // 只看單批（GET /production/runs/{id}）；/runs/latest 只回代號（P8-4）
    if (!/\/production\/runs\/(?!latest$)[^/?]+$/.test(String(url)) || (init?.method ?? 'GET') !== 'GET') return res;
    const body = await res.clone().json(), last = waiting.at(-1)?.body ?? window.__last;
    if (body.ok && last?.run.id === body.run.id && last.state.seq !== body.state.seq && body.state.status === 'running')
      waiting.push({ body, at: performance.now(), page: document.body.dataset.view });
    if (body.ok) window.__last = body;
    return res;
  };
};

// ── 操作者瀏覽器 ──
async function openBrowser() {
  const chrome = launchChrome({ chrome: opt.chrome, profile: join(out, 'operator'), port: port + 1, gl: opt.gl, size: '1440,1000' });
  let info;
  await until('操作者瀏覽器', async () => (info = await fetch(`http://127.0.0.1:${port + 1}/json/version`).then(r => r.json()).catch(() => null)));
  const link = await openCdp(info.webSocketDebuggerUrl);
  return { quit: () => { link.close(); return quitChrome(chrome); },
    // 每個分頁自己的儲存空間，等於另一台裝置
    async open(url) {
      const { browserContextId } = await link.send('Target.createBrowserContext');
      const { targetId } = await link.send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params) => link.send(method, params, sessionId), errors = [];
      link.on(m => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true });
        if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      });
      await send('Page.enable'); await send('Runtime.enable');
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${probe})()` });
      await send('Page.navigate', { url });
      const run = async (fn, ...args) => {
        const { result, exceptionDetails: bad } = await send('Runtime.evaluate',
          { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
        if (bad) throw new Error(bad.exception?.description ?? bad.text);
        return result.value;
      };
      const { windowId } = await link.send('Browser.getWindowForTarget', { targetId });
      const page = { run, errors,
        // 最小化就是真的背景分頁：document.hidden 是 true、瀏覽器不畫
        background: hidden => link.send('Browser.setWindowBounds', { windowId, bounds: { windowState: hidden ? 'minimized' : 'normal' } }),
        // selector：先捲到那裡再拍
        shot: async (file, selector) => {
          if (selector) await run(s => { document.querySelector(s)?.scrollIntoView({ block: 'start', behavior: 'instant' });
            return new Promise(done => requestAnimationFrame(() => setTimeout(done, 100))); }, selector);
          writeFileSync(join(out, file), Buffer.from((await send('Page.captureScreenshot', { format: 'jpeg', quality: 80 })).data, 'base64'));
        },
        click: selector => run(s => { const el = document.querySelector(s); if (!el || el.disabled) return false; el.click(); return true; }, selector),
        // 按上面的分頁鈕，等下一幀畫完
        go: view => run(v => { document.querySelector(`.main-nav [data-view=${v}]`).click();
          return new Promise(done => requestAnimationFrame(() => setTimeout(done))); }, view) };
      await until('3D 模型', () => run(() => document.readyState === 'complete' && document.getElementById('edit-mode-btn')
        && !document.getElementById('scene-label') && !/載入模組中/.test(document.getElementById('wire-status').textContent)).catch(() => false));
      return page;
    } };
}

// 畫面上的字，一次讀完。A 與 E 的數字同一刻讀，才能互相核對
const read = () => {
  const text = id => document.getElementById(id)?.textContent.trim() ?? null;
  const wall = key => document.querySelector(`#wall [data-f=${key}]`)?.textContent ?? null;
  return { view: document.body.dataset.view, painted: document.body.dataset.painted ?? null, clock: text('clock-big'),
    batch: text('production-id'), status: text('production-status'), text: text('production-text'), control: text('production-control'),
    scene: { steps: `${text('metric-steps')} / ${text('step-goal')}`, done: `${text('metric-done')} / ${text('piece-goal')}`,
      busy: `${text('machines-running')} / ${text('machine-total')}`, margin: text('scene-margin'), due: text('scene-due') },
    wall: { steps: wall('steps'), done: wall('done'), busy: wall('busy'), slack: wall('slack') },
    rows: Object.fromEntries([...document.querySelectorAll('.machine-status-row')].map(r => [r.dataset.machine, [r.children[2].textContent, r.children[3].textContent]])),
    cells: Object.fromEntries([...document.querySelectorAll('#wall .af-cells [data-af-pick]')].map(r => [r.dataset.afPick, [r.querySelector('strong').textContent, r.querySelector('em').textContent]])),
    stop: document.getElementById('stop-panel').getClientRects().length ? document.getElementById('stop-facts').textContent : null,
    form: [document.getElementById('stop-operator').value, document.getElementById('stop-note').value] };
};

// ── 環境 ──
const { orderId: gateOrder, edits, gate } = JSON.parse(readFileSync(new URL('../tests/fixtures/p7/same-tick.json', import.meta.url), 'utf8'));
let slow = 0; // 每張辨識截圖多等幾毫秒：同 tick 那一刻放慢，畫面才看得到中間狀態
const connectCapture = options => {
  const capture = createCapture(options);
  return { ...capture, async shoot(request) { const shot = await capture.shoot(request); await sleep(slow); return shot; } };
};
const stage = await openStage({ chrome: opt.chrome, out: join(out, 'stage'), cdpPort: port, connectCapture, dist: opt.dist });
const browser = await openBrowser();
const ledger = () => stage.factory.production.ledger, runner = () => stage.factory.runner;
const view = id => ledger().getRun(id), current = () => runner().driver.batch;
async function create(applied, sim, scenario = BASELINE) {
  const made = await runner().create(batchInput(applied, sim, { approvalId: crypto.randomUUID(), scenario }));
  if (!made.ok) throw new Error(made.message ?? made.code);
  await until('就緒', () => runner().driver.producible());
  return made.run.id;
}
const swap = id => ({ name: 'swap', seed: 1, inject: [{ kind: 'swap', at: { piece: id.split('-')[0], step: id.split('-')[1] }, actual_piece: 'P04' }] });

// ── 雙臂同一個 tick ──
async function gates() {
  let plan = switchOrder(restorePlan(null), gateOrder);
  for (const [name, args] of edits) plan = editDraft(plan, runTool(name, plan.draft, args).change);
  const { plan: { applied }, result } = applyDraft(plan), ids = gate.operations.map(op => op.id);
  const page = await browser.open(stage.front);
  for (const [name, scenario, wrong] of [['both', BASELINE, null], ...ids.map(id => [`wrong-${id}`, swap(id), id])]) {
    const id = await create(applied, result.run, scenario);
    mkdirSync(join(out, name));
    await runner().command('rate', { run_id: id, rate: 1800 });
    await until('畫面換到這一批', async () => (await page.run(read)).batch?.includes(id));
    await until('按得到開始生產', () => page.click('#production-start'));
    // 前面照 1800× 趕路，快到時放慢到 60×，每張截圖多等 700 毫秒
    await until('接近同一個 tick', () => { if (current().state.status === 'stopped') throw new Error('太早停線'); return runner().driver.clock.tick > gate.tick - 1500; });
    await runner().command('rate', { run_id: id, rate: 60 });
    slow = 700;
    const frames = [], opened = view(id).state.seq, began = performance.now();
    // 拍到畫面自己走到結果為止：伺服器先到不算，那時畫面可能還是上一刻
    const settled = shown => wrong ? shown.status === '停線' && shown.stop !== null
      : gate.operations.every(op => shown.rows[op.station]?.[0] === '運行中');
    for (let after = 0; after < 3;) {
      const file = `${name}/${String(frames.length).padStart(3, '0')}.jpg`, before = await page.run(read), server = runner().live();
      await page.shot(file);
      const next = await page.run(read);
      // 截圖前後畫面上的版本一樣，這張圖才算那一版；剛好換版的重拍
      if (before.painted !== next.painted) continue;
      frames.push({ file, ms: Math.round(performance.now() - began), server: { tick: Math.round(server.tick), wait: server.wait?.text ?? null }, painted: next.painted, clock: next.clock, status: next.status,
        rows: Object.fromEntries(gate.operations.map(op => [op.station, next.rows[op.station]])), text: next.text, stop: next.stop });
      if (settled(next)) after++;
      if (frames.length > 200) throw new Error('等不到同一個 tick 的結果');
    }
    slow = 0;
    const events = view(id).events.filter(e => e.seq > opened).map(({ seq, type, sim_tick, operation_id, station, result: r, reason }) => ({ seq, type, sim_tick, operation_id, station, result: r, reason }));
    const here = events.filter(e => e.sim_tick === gate.tick && ids.includes(e.operation_id)), tracked = here.filter(e => e.type === 'mes.track_in');
    writeFileSync(join(out, name, 'frames.json'), JSON.stringify({ run: id, gate, frames, events }, null, 1));
    const waiting = frames.filter(f => Object.values(f.rows).every(([status]) => /待辨識|待進站/.test(status)));
    check(`${name}：兩站同時停在關卡的畫面 ${waiting.length} 張`, waiting.length > 0, frames.map(f => f.rows));
    // 逐幀對事件序號：畫面那一版還沒有進站事件時，兩站都不能是運行中；錯件的批次從頭到尾都不能
    const at = seq => events.filter(e => e.seq <= seq), entered = f => tracked.length === 2 && at(Number(f.painted.split(':').at(-1))).some(e => e === tracked[1]);
    const odd = frames.filter(f => !f.painted?.startsWith(id) || Object.values(f.rows).some(([status]) => status === '運行中') !== entered(f));
    check(`${name}：${frames.length} 張畫面都對得上事件序號`, !odd.length, odd.slice(0, 3));
    if (!wrong) check('both：兩件都讀完一致才進站', same(here.map(e => e.type), ['recognition.completed', 'recognition.completed', 'mes.track_in', 'mes.track_in']), here);
    else check(`${name}：停線，兩站進站 0 筆`, tracked.length === 0 && view(id).state.interlock?.operation_id === wrong, { tracked, stop: view(id).state.interlock });
    await runner().command('terminate', { run_id: id, operator: '演練', note: '同 tick 檢查結束' });
    await until('終止', () => view(id).state.status === 'terminated');
  }
  check('沒有未處理的例外', !page.errors.length, page.errors);
}

// ── 五頁走查 ──
const summary = xs => { const a = [...xs].sort((x, y) => x - y); return { count: a.length, p95: Math.round(a[Math.ceil(a.length * .95) - 1]), max: Math.round(a.at(-1)) }; };
const lines = page => page.run(() => ({ draft: document.getElementById('draft-state').textContent, open: !document.getElementById('draft-actions').hidden,
  cards: [...document.querySelectorAll('.plan-card')].map(c => c.innerText.replace(/\s+/g, ' ')), bars: document.querySelectorAll('#planning .plan-bar').length,
  options: [...document.querySelectorAll('#option-rows tr')].map(r => ({ label: r.children[1].textContent, text: r.innerText.replace(/\s+/g, ' '), can: !r.querySelector('button')?.disabled })),
  confirm: !document.getElementById('option-confirm').hidden && document.getElementById('option-confirm').getClientRects().length > 0,
  stock: document.getElementById('resource-rows').innerText.replace(/\s+/g, ' '), total: document.getElementById('resource-total').textContent }));
const settle = page => until('版面動畫播完', () => page.run(() => !document.getElementById('draft-apply').disabled || document.getElementById('draft-actions').hidden));
const pick = (page, label) => page.run(l => { const row = [...document.querySelectorAll('#option-rows tr')].find(r => r.children[1].textContent.includes(l)); row.querySelector('button').click(); }, label);

async function planningPage(page) {
  await page.go('B');
  const start = await lines(page);
  check('B：三個方案、甘特圖、庫存與模擬估價在同一頁', start.cards.length === 3 && start.cards.every(c => /萬元/.test(c)) && start.bars === 42
    && /萬元/.test(start.total) && start.stock.length > 0, start);
  await page.shot('B-planning.jpg');
  await page.click('.plan-send');
  await pick(page, '移 CNC-R02');
  await settle(page);
  const moved = await lines(page);
  check('B：選用方案只改草稿', moved.open && /差 1 處/.test(moved.draft) && !current(), moved.draft);
  for (const view of ['A', 'C', 'D', 'E', 'B']) await page.go(view);
  check('B：切頁一圈，草稿與方案表都在', same(await lines(page), moved), { before: moved, after: await lines(page) });
  await page.click('#draft-discard');
  const dropped = await lines(page);
  check('B：捨棄後草稿回到正式布局', !dropped.open && /正式布局相同/.test(dropped.draft), dropped.draft);
  await page.click('.plan-send');
  await pick(page, '增購');
  const asked = await lines(page);
  await page.shot('B-purchase.jpg');
  await page.click('#option-confirm-no');
  const refused = await lines(page);
  check('B：增購要先確認，取消不動草稿與庫存', asked.confirm && !refused.confirm && refused.stock === dropped.stock && !refused.open, { asked: asked.confirm, refused: refused.draft });
  await pick(page, '增購');
  await page.click('#option-confirm-yes');
  await settle(page);
  const bought = await lines(page);
  check('B：確認增購後草稿的庫存與估價跟著變', bought.open && bought.stock !== dropped.stock && bought.total !== dropped.total, bought.total);
  await page.click('#draft-discard');
  check('B：捨棄也收回增購', (await lines(page)).stock === dropped.stock);
  await page.click('.plan-send');
  await pick(page, '移 CNC-R02');
  await settle(page);
  await page.click('#draft-apply');
  await until('套用建批', () => current()?.state.published && runner().driver.producible());
  const applied = await lines(page);
  check('B：套用後換成正式布局並建立批次', !applied.open && current().run.layout.modules.length > 0, applied.draft);
}

// C 頁畫的跟設備匯出同一份：每台機台的路網與停靠位、交接台
const sheet = page => page.run(() => [...document.querySelectorAll('#blueprint .af-units tbody tr')].map(r => [...r.children].slice(0, 3).map(c => c.textContent)));
const exported = layout => equipment(layout).map(u => [u.id, u.faces ? u.faces.map(f => f.network).join(' ⇄ ') : u.network, u.faces ? u.faces.map(f => f.dock).join(' ⇄ ') : u.dock]);
async function blueprintPage(page) {
  await page.go('C');
  const shown = await page.run(() => { const s = document.querySelector('#blueprint select'), out = {};
    for (const { value } of [...s.options]) { s.value = value; s.dispatchEvent(new Event('change', { bubbles: true })); out[value] = document.querySelector('#blueprint [data-f=dock]').textContent; }
    return out; });
  const rows = equipment(current().run.layout), machines = rows.filter(r => Object.hasOwn(shown, r.id));
  check('C：每台機台的路網與停靠位跟設備匯出一致', machines.length === 8 && machines.every(r => shown[r.id] === `${r.network} / ${r.dock}`), { shown, rows });
  check('C：設備清冊跟設備匯出逐列一致', same(await sheet(page), exported(current().run.layout)), { sheet: await sheet(page), exported: exported(current().run.layout) });
  await page.shot('C-blueprint.jpg');
  await page.shot('C-units.jpg', '#blueprint .af-units');
  await page.run(() => { document.querySelector('#blueprint [data-af-pick="CNC-R02"]').dispatchEvent(new MouseEvent('click', { bubbles: true })); document.querySelector('#blueprint [data-af-inspect]').click(); });
  const back = await page.run(() => ({ view: document.body.dataset.view, target: document.getElementById('monitor-target').value, badge: document.getElementById('monitor-feed-name').textContent }));
  check('C：點設備返回 A 時對準同一台', back.view === 'A' && back.target === 'CNC-R02' && back.badge.includes('CNC-R02'), back);
  await sleep(300);
  await page.shot('A-inspect.jpg');
  await page.click('#global-view-btn');
}

const locks = page => page.run(() => ['play-btn', 'reset-btn', 'seek', 'monitor-demo-btn', 'cnc-trial-station', 'cnc-shell-demo', 'edit-mode-btn'].filter(id => !document.getElementById(id).disabled));
const keep = page => page.run(() => { const c = document.getElementById('scene'); c.__mark ??= Math.random();
  return { born: window.__born, scene: c.__mark, lost: c.getContext('webgl2')?.isContextLost() ?? null, scenes: document.querySelectorAll('canvas#scene').length,
    epoch: document.getElementById('production-control').textContent }; });
const running = id => () => view(id).state.status !== 'running';

async function pages() {
  const page = await browser.open(stage.front);
  check('A 是預設首頁', (await page.run(read)).view === 'A');
  const tools = await page.run(() => { const press = id => { const b = document.getElementById(id); b.click(); return b.getAttribute('aria-pressed') === 'true'; };
    const out = { outside: press('monitor-mode-btn'), inside: press('monitor-inside-mode-btn'), global: press('global-view-btn'), edit: press('edit-mode-btn') };
    document.getElementById('edit-mode-btn').click();
    return { ...out, editOff: document.getElementById('edit-mode-btn').getAttribute('aria-pressed') === 'false',
      arms: document.querySelectorAll('#arms-list .arm-card').length, machines: document.querySelectorAll('.machine-status-row').length }; });
  check('A：編輯、機內外監視、手臂與機台都在', Object.values(tools).every(Boolean) && tools.arms === 2 && tools.machines === 8, tools);
  await planningPage(page);
  const first = current().run;
  await blueprintPage(page);
  await until('按得到開始生產', () => page.click('#production-start'));

  // 第二台裝置：看得到同一批，送不出控制命令
  const other = await browser.open(stage.front);
  await page.run(rate => { const s = document.getElementById('speed-select'); s.value = rate; s.dispatchEvent(new Event('change')); }, '1800');
  await until('開始推進', () => view(first.id).state.seq > 5);
  check('A：生產中不能試播、跳時或編輯', same(await locks(page), []), await locks(page));
  await until('唯讀裝置跟上', async () => (await other.run(read)).batch?.includes(first.id));
  const second = await other.run(read), before = stage.factory.production.control.current().epoch;
  const refused = await other.run(async id => { const out = [];
    for (const [path, body] of [['commands/terminate', { run_id: id }], ['commands/rate', { rate: 1 }], ['runs', {}], [`runs/${id}/events`, { type: 'production.terminated' }]])
      out.push((await fetch(`/production/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status);
    return out; }, first.id);
  const buttons = await other.run(() => ['play-btn', 'seek', 'production-start', 'production-new', 'speed-select', 'edit-mode-btn'].filter(id => { const b = document.getElementById(id); return !b.disabled && !b.hidden; }));
  check('E：第二台裝置唯讀，按鈕停用、直接送也全被拒', /唯讀/.test(second.control) && refused.every(s => s === 409 || s === 404) && !buttons.length
    && view(first.id).state.status === 'running' && stage.factory.production.control.current().epoch === before, { control: second.control, refused, buttons });
  await runner().command('terminate', { run_id: first.id, operator: '演練', note: '換成錯件批次' });

  // 錯件批次：停線、保留表單、處置、恢復後跑完
  const { plan: { applied }, result } = applyDraft(editDraft(restorePlan(null), runTool('move_module', restorePlan(null).draft, { id: 'CNC-R02', dock: 'B' }).change));
  const id = await create(applied, result.run, swap('P03-WIRE-03'));
  await until('畫面換到錯件批次', async () => (await page.run(read)).batch?.includes(id));
  await until('按得到開始生產', () => page.click('#production-start'));
  await until('錯件停線', async () => (await page.run(read)).stop !== null, 40);
  await sleep(300);
  const kept = await keep(page), clock = (await page.run(read)).clock;
  await page.run(() => { const n = document.getElementById('stop-note'); n.value = '還沒送出的理由'; n.dispatchEvent(new Event('input')); });
  check('A：停線中不能試播、跳時或編輯', same(await locks(page), []), await locks(page));
  const around = {};
  for (const v of ['B', 'C', 'D', 'E', 'A']) { await page.go(v); around[v] = await page.run(read); await page.shot(`stop-${v}.jpg`); }
  check('五頁切一圈，3D 實例與控制權沒換', same(await keep(page), kept), { kept, now: await keep(page) });
  check('五頁切一圈，時鐘與沒送出的停線表單都在', Object.values(around).every(p => p.clock === clock && p.form[1] === '還沒送出的理由'), around);
  check('E：停線原因、完工、機台與交期跟 A 同步', same([around.A.stop, around.A.scene.done, around.A.scene.busy, around.A.scene.steps], [around.E.stop, around.E.wall.done, around.E.wall.busy, around.E.wall.steps])
    && /錯件/.test(around.E.stop) && Object.entries(around.A.rows).every(([m, [status, piece]]) => around.E.cells[m][0] === status && around.E.cells[m][1] === piece)
    && around.E.wall.slack.replace(/[^\d.]/g, '') === around.A.scene.margin.replace(/[^\d.]/g, ''), { A: around.A, E: around.E });
  await page.click('#stop-replace');
  await until('換件', () => view(id).events.some(e => e.type === 'intervention.recorded'));
  await until('按得到重新辨識', () => page.click('#stop-reread'));
  await until('按得到恢復', () => page.click('#stop-resume'));

  // 恢復後跑完整批：每頁各看一段，量看得見的那一頁
  await page.run(rate => { window.__paints.length = 0; const s = document.getElementById('speed-select'); s.value = rate; s.dispatchEvent(new Event('change')); }, '600');
  const firstFrames = {};
  // 分頁進背景兩秒，產線照走；切回來第一幀就要是收到的最新內容，並馬上追到伺服器的版本
  async function background() {
    await page.go('A');
    await page.background(true);
    const hidden = await page.run(() => document.hidden), from = view(id).state.seq;
    await sleep(2000);
    const to = view(id).state.seq, at = performance.now();
    await page.background(false);
    await until('追到伺服器版本', () => page.run(seq => Boolean(window.__back) && window.__last.state.seq >= seq, to));
    const caught = Math.round(performance.now() - at), back = await page.run(() => window.__back);
    report.background = { hidden, from, to, caughtMs: caught, firstFrameMs: Math.round(back.ms), back };
    check('A：背景分頁切回來，第一幀就是收到的最新內容', hidden && to > from && back.latest && caught < 1000, report.background);
  }
  for (let i = 0; view(id).state.status === 'running'; i++) {
    const v = 'AEDC'[i % 4];
    // 切過去的第一幀就要是收到的最新內容；D 的截圖要從服務載回來，另記載完要多久
    await page.go(v);
    (firstFrames[v] ??= []).push(await page.run(async () => { const at = performance.now(), first = window.__shown();
      while (!window.__shown()) await new Promise(requestAnimationFrame);
      return { first, ms: Math.round(performance.now() - at), seq: window.__last?.state.seq }; }));
    for (let n = 0; n < 15 && !running(id)(); n++) await sleep(100);
    if (i === 3) await background();
  }
  await until('完成', () => view(id).state.status === 'completed');
  report.firstFrames = firstFrames;
  check('隱藏頁切回來的第一幀就是收到的最新版本，D 的截圖 500 毫秒內載完', 'AEC'.split('').every(v => firstFrames[v].every(f => f.first)) && firstFrames.D.every(f => f.ms <= 500), firstFrames);
  await until('畫面收到最後一筆', () => page.run(seq => window.__last.state.seq === seq, view(id).state.seq));
  await sleep(300);
  const paints = await page.run(() => window.__paints), by = {};
  for (const p of paints) if (p.page === p.from) (by[p.page] ??= []).push(p.ms);
  report.latency = Object.fromEntries(Object.entries(by).map(([v, ms]) => [v, summary(ms)]));
  console.log('延遲（毫秒）', JSON.stringify(report.latency));
  check('看得見的頁面更新 P95 ≤ 500 毫秒、最大 ≤ 1 秒', 'AEDC'.split('').every(v => report.latency[v]?.p95 <= 500 && report.latency[v].max <= 1000), report.latency);

  // 產品自己記的延遲（看板上那一行）要跟上面獨立量的對得上，背景那兩秒不能混進去
  const own = await page.run(() => document.getElementById('mes-link').textContent.match(/p95 (\d+) ms · 最大 (\d+) ms（(\d+) 次）/)?.slice(1).map(Number) ?? null);
  report.ownLatency = own && { p95: own[0], max: own[1], count: own[2] };
  check('看板寫的更新延遲跟獨立量的同一個量級', own && own[1] <= 1000 && own[2] > 20, report.ownLatency);

  // D：目前批次的 P03
  await page.go('D');
  await page.run(() => document.querySelector('#piece-chips [data-piece=P03]').click());
  await page.run(() => document.querySelectorAll('#piece-history details').forEach(d => { d.open = true; }));
  await until('截圖載入', () => page.run(() => [...document.querySelectorAll('#piece-history img')].every(i => i.complete && i.naturalWidth > 0)));
  const piece = () => page.run(() => ({ origin: document.querySelector('.qc-origin').textContent, history: document.getElementById('piece-history').innerText.replace(/\s+/g, ' '),
    captures: document.querySelectorAll('#piece-history figure').length, boxes: document.querySelectorAll('#piece-history svg polygon').length }));
  const mine = await piece(), ops = view(id).run.revisions[0].operations.filter(op => op.piece === 'P03');
  await page.shot('D-P03.jpg', '#piece-panel');
  await page.shot('D-P03-wire.jpg', '#piece-history .piece-step:nth-of-type(3)');
  check('D：P03 的派工、影像框、實讀、進出站與處置', mine.history.includes(id) && /第 1 版派工/.test(mine.history) && ops.every(op => mine.history.includes(op.id) && mine.history.includes(op.station))
    && mine.boxes >= ops.length * 2 && /微碼/.test(mine.history) && /進站 已確認 · 出站 已確認/.test(mine.history) && /換件/.test(mine.history) && /錯件/.test(mine.history), mine);
  check('D：標成目前批次', /^目前批次/.test(mine.origin), mine.origin);

  // 再生產一批，回看上一批
  await until('按得到再生產一批', () => page.click('#production-new'));
  await until('新批次就緒', () => current().run.id !== id && runner().driver.producible());
  const next = current().run.id;
  await until('按得到開始生產', () => page.click('#production-start'));
  await runner().command('rate', { rate: 60 });
  await page.run(old => { const s = document.getElementById('production-history'); s.value = old; s.dispatchEvent(new Event('change')); }, id);
  await until('切到歷史批次', async () => (await page.run(() => document.querySelector('.qc-origin').textContent)).includes(id));
  const old = await piece();
  await page.shot('D-history.jpg', '#quality');
  check('D：標成歷史批次', /^歷史批次/.test(old.origin) && /歷史批次/.test(old.history), old);
  await page.click('[data-source=p6]');
  await sleep(300);
  const p6 = await page.run(() => document.querySelector('.qc-origin').textContent);
  await page.shot('D-p6.jpg');
  check('D：P6 離線報告另外標示', /P6/.test(p6) && /離線/.test(p6) && !/批次 \w/.test(p6), p6);
  await page.go('E');
  const t0 = await page.run(read), s0 = runner().live().tick;
  await sleep(1000);
  const t1 = await page.run(read), secs = t => t.clock.split(':').reduce((a, n) => a * 60 + Number(n), 0);
  check('E：回看舊履歷時，3D 時鐘照目前批次走', secs(t1) > secs(t0) && Math.abs(secs(t1) - runner().live().tick / 10) < 90 && t1.batch.includes(next), { t0: t0.clock, t1: t1.clock, server: [s0, runner().live().tick], batch: t1.batch });
  await runner().command('terminate', { run_id: next, operator: '演練', note: '五頁走查結束' });
  check('沒有未處理的例外', !page.errors.length && !other.errors.length, [...page.errors, ...other.errors]);
}

const parts = { gates, pages };
let failed = null;
try { await parts[opt.part](); } catch (error) { failed = error; console.error(error); }
report.error = failed?.stack ?? null;
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
await browser.quit();
await stage.close();
const ok = !failed && checks.every(c => c.ok);
console.log(ok ? '通過' : '沒有通過');
process.exit(ok ? 0 : 1);
