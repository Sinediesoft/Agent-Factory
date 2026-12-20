// Vite dev 中介 /evidence/*（P4-5，主企劃 11.5.2 交付證據）：把一輪三單展示的紀錄寫進 .local/evidence/{展示 ID}/（不進 git）。
//   POST /evidence/rounds/{展示 ID}  body 是瀏覽器那半邊（計時、換線紀錄、切單核對、遲到回應、延遲樣本），
//                                    這裡補上批次帳、MES 實績、布局與庫存清冊，算門檻，寫檔，回 { dir, verdicts }
// 同一個展示 ID 再匯出一次就整份覆蓋（輪中途匯出、結束後再匯出都行）。
//   summary.md       各項門檻、計時明細、換線前後設備（給人看）
//   evidence.json    整份紀錄：設定與版本、換線（計時、布局、設備 ID 差異、庫存清冊、切單核對、遲到回應）、核帳、延遲樣本
//   ledger/{批次}.json  批次帳原樣（快照、逐站事件、MES 交易）
//   mes/{批次}.json     MES 實績（get_genealogy 每件）
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { equipment, inventory, reconcile, summary, verdicts } from './evidence.js';
import { latencySummary } from './production-board.js';

const PREFIX = '/evidence';
const BODY_LIMIT = 8 * 1024 * 1024; // 延遲樣本一輪約幾百筆、切單核對與換線紀錄幾 KB

// MES 實績：每件問一次 get_genealogy（經批次帳，Adapter 換成 http 也一樣）
async function mesRecords(ledger, view) {
  const pieces = [...new Set(view.run.revisions[0].operations.map(op => op.piece))];
  const out = [];
  for (const piece of pieces) {
    const reply = await ledger.callMes(view.run.id, 'get_genealogy', { piece });
    if (!reply.ok) throw new Error(`讀不到 ${view.run.id} ${piece} 的 MES 實績：${reply.code}`);
    out.push(...reply.records);
  }
  return out;
}

function versions(root) {
  const git = args => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim(); } catch { return null; } };
  return { commit: git(['rev-parse', '--short', 'HEAD']), dirty: Boolean(git(['status', '--porcelain', '--untracked-files=no'])),
    node: process.version };
}

// 錄影（計畫 D6）：tools/record-round.sh 錄在 .local/evidence/recordings/，列出這一輪開始之後的檔案
function recordings(dir, since) {
  try {
    return readdirSync(dir).filter(f => f.endsWith('.mov') && statSync(join(dir, f)).mtimeMs >= since).sort();
  } catch { return []; }
}

// browser：瀏覽器送來的半份紀錄。回整份紀錄（還沒寫檔）
export async function buildRound(ledger, browser, { root, now = new Date() } = {}) {
  const views = new Map(), records = new Map();
  for (const c of browser.changeovers.filter(c => c.runId)) {
    const view = ledger.getRun(c.runId);
    if (!view) throw new Error(`批次帳沒有 ${c.runId}`);
    views.set(c.runId, view);
    records.set(c.runId, await mesRecords(ledger, view));
  }
  const runOf = c => c?.runId ? views.get(c.runId).run : null;
  const changeovers = browser.changeovers.map((c, i) => {
    const before = runOf(browser.changeovers[i - 1]), after = runOf(c);
    return { ...c, layouts: { before: before && equipment(before.layout), after: after && equipment(after.layout) },
      inventory: after?.resources ? inventory(after) : null }; // P3 的舊批次沒存庫存
  });
  const samples = browser.latency?.samples ?? {};
  const runs = [...views.values()].map(view => ({ id: view.run.id, orderId: view.run.orderId,
    reconciliation: reconcile(view, records.get(view.run.id)), latency: latencySummary(samples[view.run.id] ?? []) }));
  const round = { id: browser.id, phase: browser.phase, exportedAt: now.toISOString(), startedAt: browser.startedAt ?? null,
    settings: browser.settings ?? {}, versions: { ...versions(root), userAgent: browser.userAgent ?? null }, changeovers, runs,
    latency: { samples, round: latencySummary(Object.values(samples).flat()) },
    recordings: recordings(join(root, '.local', 'evidence', 'recordings'), Date.parse(browser.startedAt ?? 0) || 0) };
  return { round, views, records };
}

export function writeRound(dir, { round, views, records }) {
  const results = verdicts(round);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'ledger'), { recursive: true });
  mkdirSync(join(dir, 'mes'), { recursive: true });
  const json = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + '\n');
  json('evidence.json', { ...round, verdicts: results });
  for (const [id, view] of views) json(`ledger/${id}.json`, view);
  for (const [id, list] of records) json(`mes/${id}.json`, list);
  writeFileSync(join(dir, 'summary.md'), summary(round, results));
  return results;
}

export function evidenceRoutes({ ledger, root }) {
  return async (req, res, next) => {
    const [path] = req.url.split('?', 1);
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return next();
    const match = req.method === 'POST' && /^\/evidence\/rounds\/([\w-]+)$/.exec(path);
    if (!match) return reply(res, 404, { ok: false, code: 'not_found', message: '沒有這個路由' });
    try {
      const raw = await readBody(req);
      if (raw === null) return reply(res, 413, { ok: false, code: 'too_large' });
      let browser;
      try { browser = JSON.parse(raw); } catch { return reply(res, 400, { ok: false, code: 'bad_request', message: 'body 不是 JSON' }); }
      if (browser?.id !== match[1] || !Array.isArray(browser.changeovers))
        return reply(res, 400, { ok: false, code: 'bad_request', message: '要有同一個展示 ID 與 changeovers' });
      const dir = join(root, '.local', 'evidence', match[1]);
      const results = writeRound(dir, await buildRound(ledger(), browser, { root }));
      reply(res, 200, { ok: true, dir: relative(root, dir), pass: results.every(r => r.pass), verdicts: results });
    } catch (error) {
      reply(res, 500, { ok: false, code: 'internal', message: error.message });
    }
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function reply(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// 批次帳從 /production 中介拿（跟 Vision 一樣）
export function evidenceServerPlugin() {
  return { name: 'agent-factory-evidence', configureServer(server) {
    const production = server.config.plugins.find(p => p.name === 'agent-factory-production');
    server.middlewares.use(evidenceRoutes({ ledger: () => production.api.ledger, root: server.config.root }));
  } };
}
