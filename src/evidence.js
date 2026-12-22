// 驗收紀錄（P4-5，主企劃 11.5.1、11.5.2 交付證據）。純函式，瀏覽器與 dev server 都用：
//   reconcile(view, mesRecords)  一批的逐站核帳：批次帳的辨識、進出站對 MES 實績
//   inventory(run)               批次快照的庫存清冊：每種設備的庫存、上場、在庫
//   switchProblems(check)        切單到新批可生產那一刻，相機、MES、看板、甘特圖是不是都換成新批
//   verdicts(round)              各項門檻的通過與否
//   summary(round)               給人看的 Markdown
// 匯出的寫檔在 src/evidence-server.js；瀏覽器那半邊（計時、延遲樣本、切單核對）由 app.js 組。
import { catalog, layoutSnapshot, placedCounts, unitLabel } from './factory-layout.js';
import { isolatedIn } from './production-run.js';
import { pieceCode } from './recognition.js';

// 主企劃 11.5.1、11.5.2 的門檻（12-19 放寬自動規劃與總耗時，P4-trial 後凍結）
export const LIMITS = Object.freeze({
  planningMs: 10 * 60 * 1000, applyingMs: 5000, totalMs: 10 * 60 * 1000 + 5000, motionSeconds: 15,
  latencyP95Ms: 500, latencyMaxMs: 1000,
});
// 首段換線退回 4 類專用機台、次段調回 3 類（11.5.1 設備沿用率）
const CATEGORY_MOVES = { 1: { key: 'returned', count: 4, text: '退回' }, 2: { key: 'deployed', count: 3, text: '調回' } };

// ── 逐站核帳 ──

// view：批次帳 GET /runs/{id}（run、events、state）。mesRecords：MES get_genealogy 每件的 records 接起來。
// 只算生效版本、沒隔離的工序。回每道的明細與總數；problems 是不合格的項目（空的才算通過）
export function reconcile(view, mesRecords) {
  const { run, events, state } = view;
  const revision = run.revisions.find(r => r.revision === state.revision), isolated = isolatedIn(run, state);
  const ops = revision.operations.filter(op => !isolated.has(op.piece));
  const own = run.revisions[0].operations.map(op => op.piece);
  const codes = new Set(own.map(piece => pieceCode(run.recipeCode, piece, run.date)));
  const rows = ops.map(op => {
    const mine = events.filter(e => e.operation_id === op.id);
    const trackIn = mine.find(e => e.type === 'mes.track_in'), trackOut = mine.find(e => e.type === 'mes.track_out');
    const progress = state.operations[op.id], last = progress.recognitions.at(-1);
    const before = seq => events.filter(e => e.seq < seq);
    // 進站前最後一次辨識一致，或停線中人工放行
    const cleared = trackIn && (() => {
      const seen = before(trackIn.seq).filter(e => e.operation_id === op.id);
      const read = seen.filter(e => e.type === 'recognition.completed').at(-1);
      const release = seen.some(e => e.type === 'intervention.recorded' && e.action === 'release');
      return read?.result === 'match' || (release && read?.result !== 'mismatch');
    })();
    // 進站確認前時鐘不能過加工起點，出站確認前不能過加工終點（未確認先加工）
    const early = [trackIn && before(trackIn.seq).some(e => e.sim_tick > op.start) && 'track_in',
      trackOut && before(trackOut.seq).some(e => e.sim_tick > op.end) && 'track_out'].filter(Boolean);
    const mes = kind => mesRecords.filter(r => r.kind === kind && r.operation_id === op.id);
    return { operation_id: op.id, piece: op.piece, station: op.station, recognitions: progress.recognitions.length,
      result: last?.result ?? null, released: Boolean(progress.release), trackIn: Boolean(trackIn), trackOut: Boolean(trackOut),
      cleared: Boolean(cleared), early, mesIn: mes('track_in').length, mesOut: mes('track_out').length,
      mesStations: [...new Set([...mes('track_in'), ...mes('track_out')].map(r => r.station))] };
  });
  // 跨批誤用：判一致的讀值，微碼卻不是這一批任何一件的（前批或別張工單的標記）
  const crossBatch = events.filter(e => e.type === 'recognition.completed' && e.result === 'match'
    && !codes.has(e.reading?.datamatrix?.text)).map(e => e.event_id);
  const foreignMes = mesRecords.filter(r => r.operation_id && !run.revisions.some(rev => rev.operations.some(op => op.id === r.operation_id)))
    .map(r => r.event_id);
  const list = (test, field = 'operation_id') => rows.filter(test).map(r => r[field]);
  const totals = {
    operations: ops.length,
    recognized: rows.filter(r => r.result === 'match' || r.released).length,
    recognitions: rows.reduce((n, r) => n + r.recognitions, 0),
    trackIn: rows.filter(r => r.trackIn).length, trackOut: rows.filter(r => r.trackOut).length,
    mesIn: rows.reduce((n, r) => n + r.mesIn, 0), mesOut: rows.reduce((n, r) => n + r.mesOut, 0),
    done: state.done.length, quantity: own.length ? new Set(own).size : 0,
  };
  const problems = {
    missing: list(r => !r.trackIn || !r.trackOut || !r.mesIn || !r.mesOut),
    duplicate: list(r => r.mesIn > 1 || r.mesOut > 1),
    wrongStation: list(r => r.mesStations.some(s => s !== r.station)),
    unconfirmed: list(r => r.trackIn && !r.cleared),
    early: list(r => r.early.length > 0),
    crossBatch: [...crossBatch, ...foreignMes],
  };
  return { runId: run.id, orderId: run.orderId, status: state.status, totals, problems, operations: rows,
    ignored: state.ignored, ok: state.status === 'completed' && Object.values(problems).every(p => !p.length)
      && totals.recognized === totals.operations && totals.mesIn === totals.operations && totals.mesOut === totals.operations };
}

// ── 庫存清冊 ──

export function inventory(run) {
  const placed = placedCounts(run.layout);
  return Object.keys(catalog).map(type => ({ type, label: catalog[type].label, unit: unitLabel(type),
    stock: run.resources.stock[type], placed: placed[type], storage: run.resources.stock[type] - placed[type] }));
}
// 設備清冊：每台機台、手臂、換爪架與交接台，解算後接在哪個路網的哪個停靠位。工程藍圖（C 頁）與驗收紀錄用同一份。
// 交接台跨在路網之間，列兩面 faces；沒接上的 dock、network 是 null
export function equipment(layout) {
  const { modules, networks, handoffs } = layoutSnapshot(layout);
  return modules.filter(m => m.group !== 'rail').map(({ id, type, dock }) => {
    const faces = handoffs.find(h => h.id === id)?.faces;
    return faces ? { id, type, faces } : { id, type, dock, network: networks.find(n => n.docks.includes(dock))?.id ?? null };
  });
}

// ── 切單核對（11.5.2 兩次切單）──

// check：新批首次加工前各畫面的狀態（app.js 在看板與甘特圖切到新批的那一刻記下）
//   { runId, orderId, revision, quantity, stations,              新批本身與快照布局的機台
//     cameras: { runId, ready, stations }, mes: { published },     辨識相機綁定、MES 派工確認的版本
//     board: { runId, orderId, revision, done, recognitions },     看板
//     gantt: { heading, revision, actual }, pip: { stale } }       甘特圖、監控子畫面殘留的舊批截圖
export function switchProblems(check) {
  if (!check) return ['沒有切單核對紀錄'];
  const out = [], same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  if (check.cameras.runId !== check.runId || !check.cameras.ready) out.push('辨識相機不是這一批或沒就緒');
  else if (!same(check.cameras.stations, check.stations)) out.push('相機清單和新布局的機台不同');
  if (check.mes.published < check.revision) out.push('MES 還沒確認這一版派工');
  if (check.board.runId !== check.runId || check.board.orderId !== check.orderId || check.board.revision !== check.revision)
    out.push('看板不是這一批這一版');
  if (!check.gantt.heading?.includes(check.runId) || check.gantt.revision !== check.revision) out.push('甘特圖不是這一批這一版');
  if (check.board.done !== 0) out.push(`完工數不是 0/${check.quantity}`);
  if (check.board.recognitions || check.gantt.actual || check.pip.stale) out.push('有舊批的統計、色條或截圖殘留');
  return out;
}

// ── 門檻 ──

const pass = (id, label, value, limit, ok) => ({ id, label, value, limit, pass: Boolean(ok) });
const secs = ms => ms == null ? '—' : `${(ms / 1000).toFixed(1)} 秒`;

// round：evidence-server.js 組好的整份紀錄（changeovers、runs、latency）
export function verdicts(round) {
  const out = [];
  for (const c of round.changeovers.filter(c => !c.initial)) {
    const t = c.times, tag = `第 ${c.index} 次換線（${c.from} → ${c.to}）`, move = CATEGORY_MOVES[c.index];
    out.push(pass(`c${c.index}.planning`, `${tag} 自動規劃`, secs(t.planning), '≤ 10 分', t.planning != null && t.planning <= LIMITS.planningMs));
    out.push(pass(`c${c.index}.applying`, `${tag} 套用至可生產`, secs(t.applying), '≤ 5 秒', t.applying != null && t.applying <= LIMITS.applyingMs));
    out.push(pass(`c${c.index}.total`, `${tag} 換線總耗時`, secs(t.total), '≤ 10 分 5 秒', t.total != null && t.total <= LIMITS.totalMs));
    out.push(pass(`c${c.index}.confirms`, `${tag} 確認次數`, c.confirms, '1 次', c.confirms === 1));
    out.push(pass(`c${c.index}.motion`, `${tag} 模擬換線時長`, `${c.motionSeconds} 秒`, '0～15 秒', c.motionSeconds > 0 && c.motionSeconds <= LIMITS.motionSeconds));
    out.push(pass(`c${c.index}.shared`, `${tag} 共用站沿用`, `${c.shared.length}/3 類`, '3/3', c.shared.length === 3));
    out.push(pass(`c${c.index}.stock`, `${tag} 庫存差額`, c.stockDelta.length ? c.stockDelta.map(d => `${d.label} ${d.change}`).join('、') : '0', '0',
      !c.stockDelta.length));
    if (move) out.push(pass(`c${c.index}.categories`, `${tag} ${move.text}專用機台`, `${c[move.key].length} 類`, `${move.count} 類`,
      c[move.key].length === move.count));
    const problems = switchProblems(c.switch);
    out.push(pass(`c${c.index}.switch`, `${tag} 新批首次加工前畫面一致`, problems.join('、') || '一致', '全部相符', !problems.length));
    out.push(pass(`c${c.index}.stale`, `${tag} 舊批遲到回應`, c.stale ? `當批進度變動 ${c.stale.progressChanges} 次${c.stale.oldViewable ? '' : '，舊批讀不到'}`
      : '沒有注入', '0 次、舊批可回看', c.stale && c.stale.progressChanges === 0 && c.stale.oldViewable));
  }
  for (const r of round.runs) {
    const { totals, problems } = r.reconciliation, n = totals.operations;
    const counts = `辨識一致 ${totals.recognized}、進站 ${totals.mesIn}、出站 ${totals.mesOut}／${n} 道`;
    const bad = Object.entries(problems).filter(([, v]) => v.length).map(([k, v]) => `${PROBLEM_TEXT[k]} ${v.length}`);
    out.push(pass(`run.${r.id}`, `${r.orderId} ${r.id} 逐站核帳`, bad.length ? `${counts}；${bad.join('、')}` : counts,
      `各 ${n}，異常 0`, r.reconciliation.ok));
    out.push(pass(`run.${r.id}.done`, `${r.orderId} ${r.id} 完工`, `${totals.done}/${totals.quantity}`, `${totals.quantity}/${totals.quantity}`,
      totals.done === totals.quantity));
  }
  const l = round.latency.round;
  out.push(pass('latency.p95', '畫面更新 p95', l.p95 == null ? '沒有樣本' : `${Math.round(l.p95)} 毫秒（${l.count} 筆）`, '≤ 500 毫秒',
    l.p95 != null && l.p95 <= LIMITS.latencyP95Ms));
  out.push(pass('latency.max', '畫面更新最大值', l.max == null ? '沒有樣本' : `${Math.round(l.max)} 毫秒`, '≤ 1 秒',
    l.max != null && l.max <= LIMITS.latencyMaxMs));
  return out;
}
const PROBLEM_TEXT = { missing: '漏站', duplicate: '重複報工', wrongStation: '站點不符', unconfirmed: '未確認先進站',
  early: '未確認先加工', crossBatch: '跨批誤用' };

// ── 給人看的摘要 ──

export function summary(round, results = verdicts(round)) {
  const ok = results.every(r => r.pass), row = cells => `| ${cells.join(' | ')} |`;
  const lines = [`# 三單連續展示驗收紀錄 ${round.id}`, '',
    `匯出時間 ${round.exportedAt}；展示狀態 ${round.phase}；規劃者 ${round.settings.planner}；倍率 ${round.settings.rate}×；`
    + `程式版本 ${round.versions.commit ?? '不明'}${round.versions.dirty ? '（有未提交的改動）' : ''}。`, '',
    `**${ok ? '全部通過' : `${results.filter(r => !r.pass).length} 項沒過`}**`, '',
    row(['項目', '結果', '門檻', '通過']), row(['---', '---', '---', '---']),
    ...results.map(r => row([r.label, String(r.value), r.limit, r.pass ? '✓' : '✗'])), '', '## 計時明細', '',
    row(['換線', '自動規劃', '等你確認（不計）', '套用至可生產', '其中：布局、相機、MES 派工、看板與甘特圖', '換線總耗時', '未扣除的總時間']),
    row(['---', '---', '---', '---', '---', '---', '---']),
    ...round.changeovers.map(c => row([c.initial ? `初次建線 ${c.to}` : `${c.from} → ${c.to}`, secs(c.times.planning), secs(c.times.waiting),
      secs(c.times.applying), ['layout', 'cameras', 'dispatched', 'screens'].map(k => secs(c.times.ready?.[k])).join('、'),
      secs(c.times.total), secs(c.times.gross)])), '',
    '## 換線前後設備', '',
    ...round.changeovers.filter(c => !c.initial).flatMap(c => [`- ${c.from} → ${c.to}：沿用 ${c.kept.join('、') || '無'}；`
      + `退回 ${c.ids.removed.join('、') || '無'}；新增 ${c.ids.added.join('、') || '無'}；移動 ${c.ids.moved.join('、') || '無'}；`
      + `沿用率 ${c.retention.kept}/${c.retention.of}`]), '',
    `錄影：${round.recordings.length ? round.recordings.join('、') : '沒有找到這一輪的錄影'}`, '',
    '明細在 evidence.json（計時、布局、庫存清冊、核對、延遲樣本），批次帳與 MES 實績在 ledger/、mes/。'];
  return lines.join('\n') + '\n';
}
