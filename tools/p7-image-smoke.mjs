// 兩個映像的試跑（P7-2 入口、P7-3 復原）：用正式的 deploy/compose.factory.yaml 起容器，只把 tailscale 換成替身，
// 檢查容器內容與權限、存取規則、跑完整批 SO-001、故障後復原，最後備份並還原到新卷。
//   docker build -f deploy/factory.Dockerfile -t agent-factory:<版本> .
//   docker build -f deploy/capture.Dockerfile -t agent-factory-capture:<版本> .
//   node tools/p7-image-smoke.mjs --version <版本> --out <空資料夾>
// 專案名稱固定是 agent-factory-smoke，結束時連同自己的卷一起刪，不碰正式的 agent-factory 專案。平常由 .github/workflows/images.yml 跑。
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { ORDERS } from '../src/config.js';
import { createControl } from '../src/control.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { productionClient } from '../src/production-client.js';
import { FINAL } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';

const { values: opt } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' } } });
const out = resolve(opt.out), backups = join(out, 'backups'), PROJECT = 'agent-factory-smoke', FRONT = 'http://127.0.0.1:18080';
const HOST = 'factory.example.ts.net', HERMES = 'mail.example.ts.net', OPERATOR = 'operator@example.com', RATE = 1800;
if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} 不是空的`);
mkdirSync(backups, { recursive: true });

const exec = promisify(execFile);
// 回 { code, out, err }，不丟例外；要成功的用 must
async function run(file, ...args) {
  try { const { stdout, stderr } = await exec(file, args, { maxBuffer: 2 ** 26 }); return { code: 0, out: stdout.trim(), err: stderr.trim() }; }
  catch (e) { return { code: e.code ?? 1, out: (e.stdout ?? '').trim(), err: (e.stderr ?? e.message).trim() }; }
}
const must = async (...args) => { const r = await run(...args); if (r.code !== 0) throw new Error(`${args.join(' ')}\n${r.err}`); return r.out; };
const BASE = ['compose', '-p', PROJECT, '--env-file', join(out, 'smoke.env'), '-f', 'deploy/compose.factory.yaml'];
const dc = (...args) => must('docker', ...BASE, '-f', 'deploy/smoke/compose.smoke.yaml', ...args);
const tryDc = (...args) => run('docker', ...BASE, '-f', 'deploy/smoke/compose.smoke.yaml', ...args);
const inspect = async service => JSON.parse(await must('docker', 'inspect', await dc('ps', '-aq', service)))[0];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ok, seconds = 60) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(200)) { const got = await ok(); if (got) return got; }
  throw new Error(`等不到：${what}`);
};

const report = { version: opt.version, checks: [] };
function check(name, ok, detail) {
  report.checks.push({ name, ok: Boolean(ok), ...(detail !== undefined && { detail }) });
  console.log(`${ok ? '通過' : '失敗'}  ${name}${detail === undefined ? '' : `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

// 自簽憑證與密鑰都是當場產生的測試值
async function prepare() {
  await must('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', join(out, 'hermes.key'), '-out', join(out, 'hermes.pem'),
    '-subj', `/CN=${HERMES}`, '-addext', `subjectAltName=DNS:${HERMES}`);
  writeFileSync(join(out, 'ca.pem'), await must('cat', join(out, 'hermes.pem')) + '\n');
  writeFileSync(join(out, 'factory_hmac'), `${crypto.randomUUID()}\n`);
  for (const f of ['hermes.key', 'hermes.pem', 'ca.pem', 'factory_hmac']) chmodSync(join(out, f), 0o644);
  chmodSync(backups, 0o777); // 容器內是 uid 1000
  writeFileSync(join(out, 'smoke.env'), Object.entries({ FACTORY_VERSION: opt.version, FACTORY_HOST: HOST, FACTORY_OPERATORS: OPERATOR,
    HERMES_FACTORY_URL: `https://${HERMES}`, FACTORY_HMAC_FILE: join(out, 'factory_hmac'), FACTORY_BACKUP_DIR: backups, SMOKE_DIR: out })
    .map(([k, v]) => `${k}=${v}\n`).join(''));
}

const factoryReady = async () => {
  const r = await tryDc('exec', '-T', 'factory', 'node', '-e', "fetch('http://127.0.0.1:8080/health/ready').then(async r=>console.log(await r.text()))");
  try { const body = JSON.parse(r.out); return body.ok && body; } catch { return null; }
};
const reach = (host, port) => new Promise(done => {
  const s = connect({ host, port, timeout: 2000 });
  s.once('connect', () => { s.destroy(); done(true); });
  for (const e of ['error', 'timeout']) s.once(e, () => { s.destroy(); done(false); });
});
const call = (path, { method = 'GET', user, origin, body } = {}) => fetch(FRONT + path, { method, body,
  headers: { ...(user && { 'x-smoke-user': user }), ...(origin && { origin }), ...(body && { 'content-type': 'application/json' }) } });

async function contents() {
  const base = JSON.parse(await must('docker', ...BASE, '--profile', 'backup', 'config', '--format', 'json'));
  check('正式 Compose 沒有對外的埠', Object.values(base.services).every(s => !s.ports?.length));
  const sh = (service, script) => tryDc('exec', '-T', service, 'sh', '-c', script);
  const [who, seen, dirt, write, browser] = await Promise.all([
    sh('factory', 'id -u'), sh('factory', 'ls /app; ls /app/node_modules'),
    sh('factory', "find /app -path /app/node_modules -prune -o \\( -name '.env*' -o -name '*.test.js' -o -name 'mes.config.json' -o -name '*.sqlite' \\) -print"),
    sh('factory', 'touch /app/x || touch /usr/x'), sh('capture', 'id -u')]);
  check('factory 用一般使用者跑', who.out === '1000', `uid ${who.out}`);
  check('取像瀏覽器用一般使用者跑', browser.out === '10001', `uid ${browser.out}`);
  check('映像裡沒有 Vite、測試、工具與部署檔', !/^(vite|tests|tools|deploy|docs|services\/datagen)$/m.test(seen.out), seen.out.split('\n').join(' '));
  check('映像裡沒有設定、密鑰與資料庫', dirt.out === '' && dirt.code === 0, dirt.out || undefined);
  check('根檔案系統唯讀', write.code !== 0);
  const { NetworkSettings: net } = await inspect('net'), ip = Object.values(net.Networks)[0].IPAddress;
  check('同網段連不到 8080 與除錯埠 9222', !await reach(ip, 8080) && !await reach(ip, 9222) && await reach(ip, 18080), ip);
}

async function access() {
  const status = async (...a) => (await call(...a)).status;
  const [page, none, other, noOrigin, cross, live, queue, put, direct] = await Promise.all([
    status('/'), status('/', { user: 'none' }), status('/production/live', { user: 'other@example.com' }),
    status('/production/control', { method: 'POST', body: '{"holder":"x"}' }), status('/production/control', { method: 'POST', body: '{"holder":"x"}', origin: 'https://evil.example' }),
    status('/production/live'), call('/hermes/queue').then(async r => ({ status: r.status, body: await r.json().catch(() => null) })),
    control.fetch(`${FRONT}/hermes/queue`, { method: 'PUT', body: '{"mode":"demo"}' }).then(r => r.status), status('/factory/queue')]);
  check('名單內的帳號看得到頁面與批次', page === 200 && live === 200, [page, live]);
  check('沒有帳號、名單外的帳號進不來', none === 403 && other === 403, [none, other]);
  check('寫入沒有同源 Origin 就拒絕', noOrigin === 403 && cross === 403, [noOrigin, cross]);
  check('經代理連到假 Hermes，簽章正確', queue.status === 200 && queue.body?.tunnels > 0, queue);
  check('不能切 Hermes 佇列，也沒有直通 /factory', put === 404 && direct === 404, [put, direct]);
}

const control = createControl({ holder: 'smoke', base: `${FRONT}/production`,
  fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, origin: `https://${HOST}` } }) });
const api = productionClient({ base: `${FRONT}/production`, fetch: control.fetch });
const okay = async (what, reply) => { const r = await reply; if (!r.ok) throw new Error(`${what}：${r.message ?? r.code}`); return r; };
const view = async id => { const r = await api.get(id); return r.ok ? r : null; }; // 服務重啟中讀不到
const camera = async () => (await api.live()).cameras?.ready === true;
const reached = (id, n) => async () => (await view(id))?.state.counts.trackOut >= n;
const ended = id => async () => { const s = (await view(id))?.state.status; return FINAL.has(s) || s === 'stopped'; };

async function begin() {
  const { applied } = restorePlan(null), sim = runLayout(applied.layout, 'SO-001', applied.resources).run;
  const { run: { id } } = await okay('建批', api.create(batchInput({ ...applied, orderId: 'SO-001', recipeVersion: ORDERS['SO-001'].recipe.version }, sim,
    { approvalId: crypto.randomUUID(), scenario: BASELINE })));
  await until('就緒', async () => (await view(id))?.state.published && await camera(), 90);
  await okay('倍率', api.command('rate', { rate: RATE }));
  await okay('開始', api.command('start', { run_id: id }));
  return id;
}
async function resume(id) {
  await until('相機接回', camera, 90);
  await okay('倍率', api.command('rate', { rate: RATE }));
  await okay('恢復', api.command('resume', { run_id: id, operator: '試跑' }));
}
const stat = xs => { const s = [...xs].sort((a, b) => a - b), q = p => Math.round(s[Math.ceil(s.length * p) - 1]); return { p50: q(.5), p95: q(.95), max: q(1) }; };
async function result(id) {
  const { state, events, transactions } = await view(id), reads = events.filter(e => e.type === 'recognition.completed');
  return { status: state.status, stops: events.filter(e => e.type === 'interlock.raised').map(e => e.reason), reads: reads.length,
    match: reads.filter(e => e.result === 'match').length, trackIn: state.counts.trackIn, trackOut: state.counts.trackOut, transactions: transactions.length,
    renderMs: stat(reads.map(e => e.reading.timing.render)) };
}
const whole = r => r.status === 'completed' && r.transactions === 85 && [r.reads, r.match, r.trackIn, r.trackOut].every(n => n === 42);
// 容器自己的 cgroup：記憶體峰值（含頁面快取）、目前值與 CPU 秒
async function usage(service) {
  const r = await tryDc('exec', '-T', service, 'sh', '-c', 'cd /sys/fs/cgroup && cat memory.peak memory.current && grep -E "^(usage_usec|throttled_usec)" cpu.stat');
  const [peak, current, cpu, throttled] = r.out.split('\n').map(l => Number(l.split(' ').at(-1)));
  return { peakMB: Math.round(peak / 2 ** 20), nowMB: Math.round(current / 2 ** 20), cpuSeconds: cpu / 1e6, throttledSeconds: +(throttled / 1e6).toFixed(1) };
}

async function normal() {
  const before = await usage('capture'), began = performance.now(), id = await begin(), started = performance.now();
  await until('批次結束', ended(id), 300);
  const seconds = +((performance.now() - started) / 1000).toFixed(1), [capture, factory, r] = await Promise.all([usage('capture'), usage('factory'), result(id)]);
  capture.cpuSeconds = +(capture.cpuSeconds - before.cpuSeconds).toFixed(1);
  factory.cpuSeconds = +factory.cpuSeconds.toFixed(1);
  report.normal = { ...r, prepareSeconds: +((started - began) / 1000).toFixed(1), seconds, capture, factory };
  check('沒有分頁跑完 SO-001，進站、出站、讀值各 42', whole(r) && !r.stops.length, report.normal);
}

async function faults() {
  const id = await begin(), restarts = async s => (await inspect(s)).RestartCount;
  await until('先做幾道', reached(id, 4));
  await tryDc('exec', '-T', 'capture', 'sh', '-c', 'kill -9 -1'); // 瀏覽器自己當掉
  await until('Docker 重開取像容器', async () => await restarts('capture') >= 1);
  const at = (await view(id)).state.counts.trackOut;
  await until('自動接著做', reached(id, at + 2), 90);
  check('瀏覽器當掉後自動重開，不用停線', (await result(id)).stops.length === 0);

  await dc('stop', 'capture');
  const lost = performance.now();
  await until('取像失聯停線', ended(id), 60);
  const held = +((performance.now() - lost) / 1000).toFixed(1), refused = (await api.command('resume', { run_id: id, operator: '試跑' })).code;
  check('取像失聯約 30 秒後停線，相機沒回來不能恢復', held > 25 && held < 40 && refused === 'capture_lost', { held, refused });
  await dc('start', 'capture');
  await resume(id);

  await until('再做幾道', reached(id, 18));
  await dc('stop', 'factory');
  const { State: stopped } = await inspect('factory');
  check('factory 收到停止訊號會自己收尾', stopped.ExitCode === 0 && !stopped.OOMKilled, `exit ${stopped.ExitCode}`);
  await dc('start', 'factory');
  await until('服務重啟', factoryReady, 90);
  await resume(id);

  await until('再做幾道', reached(id, 28));
  await tryDc('exec', '-T', 'tailscale', 'node', '-e', "process.kill(1, 'SIGUSR2')"); // 入口自己當掉
  await until('Docker 重開入口容器', async () => await restarts('tailscale') >= 1);
  const back = await until('入口重開後還連得到', async () => (await call('/production/live').catch(() => null))?.status === 200, 45).catch(() => false);
  check('入口容器重開後，網站仍連得到', back);
  if (!back) await dc('up', '-d', '--force-recreate'); // 讓後面的檢查能繼續
  await until('就緒', factoryReady, 90);
  if ((await view(id)).state.status === 'stopped') await resume(id);
  await until('批次結束', ended(id), 300);
  report.faults = await result(id);
  check('故障後同一批做完，沒有重複報工', whole(report.faults) && report.faults.stops.slice(0, 2).join() === 'capture_lost,service_restart', report.faults);
}

async function backups_() {
  const tool = (extra, ...args) => tryDc('run', '--rm', '-T', ...extra, 'backup', ...args), volume = `${PROJECT}-restored`;
  const live = await tool([], 'backup', '--data', '/data', '--to', '/backups');
  check('服務開著時拒絕備份', live.code !== 0 && /先停服務/.test(live.err), live.err.split('\n').at(-1));
  await dc('stop', 'factory');
  const made = await tool([], 'backup', '--data', '/data', '--to', '/backups');
  check('整卷備份', made.code === 0, made.out || made.err);
  if (made.code) return;
  await must('docker', 'volume', 'create', volume);
  try {
    const restored = await tool(['-v', `${volume}:/restore`], 'restore', '--from', JSON.parse(made.out).path, '--data', '/restore');
    const r = restored.code ? null : JSON.parse(restored.out);
    check('還原到新卷，重送新增 0 筆', r?.batches === 2 && r.added === 0 && r.pending === 0 && r.resent > 0, restored.out || restored.err);
  } finally { await run('docker', 'volume', 'rm', volume); }
}

let failure = null;
try {
  await prepare();
  const began = performance.now();
  await dc('up', '-d');
  const ready = await until('就緒', factoryReady, 120);
  check('容器全部就緒', true, { seconds: +((performance.now() - began) / 1000).toFixed(1), ...ready.checks });
  await contents();
  if (!await control.start()) throw new Error('拿不到控制權');
  await access();
  await normal();
  await faults();
  const states = await Promise.all(['factory', 'capture'].map(inspect));
  check('沒有記憶體不足', states.every(s => !s.State.OOMKilled));
  await backups_();
} catch (error) { failure = error; report.error = error.stack; console.error(error); }
writeFileSync(join(out, 'containers.log'), (await tryDc('logs', '--no-color', '--timestamps')).out);
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
await tryDc('down', '-v', '--timeout', '5');
const bad = report.checks.filter(c => !c.ok);
console.log(failure || bad.length ? `沒有通過：${[...bad.map(c => c.name), failure?.message].filter(Boolean).join('；')}` : `${report.checks.length} 項全部通過`);
process.exit(failure || bad.length ? 1 : 0);
