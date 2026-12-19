// 三單連續展示與換線紀錄（P2-8，主企劃 6.6、11.5.1）。不碰 DOM：畫面在 showcase-panel.js，app.js 接上草稿、回放與 Hermes。
//
// 流程：按一次「開始」→ 每單：換新草稿 → 請規劃者（Hermes，開發時可用工具腳本代替）規劃 → 預選推薦方案
// → 改動動畫播完、草稿通過檢查時「方案可確認」→ 使用者按一次「確認套用」→ 回放 → 回放完成（P3 之前代替生產完成）帶下一單。
// 驗證失敗、Hermes 沒給方案、推薦要增購或使用者捨棄時暫停，顯示原因，按「重新規劃」從正式布局重來。
//
// 計時（主企劃 11.5.1）用瀏覽器單調時鐘，時間點依換線代號（showcase.id#第幾單）記在 timeline，每個只記第一次，
// 所以重新整理、Hermes 重連或下一個工具呼叫都不會讓計時歸零：
//   batch_done 前批完成（第一單是按下開始，初次建線另計）→ plan_ready 方案可確認 → confirmed 按下確認套用
//   → producing 新批可生產（P2 沒有 MES 與相機，套用成功就算）
import { ORDERS } from './config.js';
import { catalog, groupOf } from './factory-layout.js';
import { mark } from './hermes-timing.js';
import { layoutDiff, motionSchedule } from './layout-diff.js';

export const SHOWCASE_ORDERS = Object.freeze(['SO-001', 'SO-002', 'SO-003']);
// 三單共用的站：設備沿用率另外看這三類有沒有沿用原機台
export const SHARED_TYPES = Object.freeze(['rough', 'grind', 'cmm']);
const STATE_KEY = 'agentFactory.showcase.v1';

// ── 展示限定：場上只留當單工序需要的機型（compare_options 排序前先檢查）──

export function idleMachineTypes(layout, orderId) {
  const stages = new Set(ORDERS[orderId].recipe.route.map(step => step.id));
  return [...new Set(layout.modules.filter(r => groupOf(r) === 'machine' && !stages.has(catalog[r.type].stage)).map(r => r.type))];
}
export function showcaseProblem(layout, orderId) {
  const idle = idleMachineTypes(layout, orderId);
  return idle.length ? `展示限定：${orderId} 用不到${idle.map(t => catalog[t].label).join('、')}，要退回庫存` : null;
}

// ── 換線紀錄：前後兩份正式布局（plan-state.js 的 Applied）依設備 ID 比對 ──

const machinesOf = layout => layout.modules.filter(r => groupOf(r) === 'machine');
const byType = counts => Object.entries(counts).map(([type, n]) => ({ type, label: catalog[type].label, count: Math.abs(n) }));
export function changeoverRecord(before, after) {
  const was = machinesOf(before.layout), now = new Set(machinesOf(after.layout).map(r => r.id));
  const diff = layoutDiff(before.layout, after.layout);
  const ids = kind => diff.entries.filter(e => e.kind === kind).map(e => e.id);
  const placed = Object.entries(diff.stock);
  const schedule = motionSchedule(diff);
  return {
    from: before.orderId, to: after.orderId,
    kept: was.filter(r => now.has(r.id)).map(r => r.id), // 沿用的機台
    retention: { kept: was.filter(r => now.has(r.id)).length, of: was.length },
    shared: SHARED_TYPES.filter(t => was.some(r => r.type === t && now.has(r.id))),
    counts: diff.counts,
    ids: { removed: ids('removed'), added: ids('added'), moved: ids('moved'), reattached: ids('reattached') },
    returned: byType(Object.fromEntries(placed.filter(([, n]) => n < 0))), // 退回庫存
    deployed: byType(Object.fromEntries(placed.filter(([, n]) => n > 0))), // 從庫存調出
    // 庫存總數的差額：三單共用一份設備清冊，沒有增購時是空的
    stockDelta: Object.keys(catalog).filter(t => after.resources.stock[t] !== before.resources.stock[t])
      .map(t => ({ type: t, label: catalog[t].label, change: after.resources.stock[t] - before.resources.stock[t] })),
    motionSeconds: Math.round((schedule.at(-1)?.end ?? 0) * 10) / 10, // 模擬換線時長：1 倍速的拆裝動畫
  };
}

// ── 計時 ──

// 一段換線的耗時（毫秒）。還沒結束的段落算到 now；now 為 null 時沒發生的段落是 null。
// planning 自動規劃（前批完成到方案可確認）、waiting 等使用者確認（不計入）、applying 套用至可生產、
// total 換線總耗時（扣掉 waiting）、gross 沒扣的總時間。
export function changeoverTimes(timeline, key, now = null) {
  const at = point => timeline.find(m => m.request === key && m.point === point && m.call === null)?.at ?? null;
  const start = at('batch_done'), ready = at('plan_ready'), confirmed = at('confirmed'), producing = at('producing');
  const span = (from, to) => from === null || (to ?? now) === null ? null : (to ?? now) - from;
  const gross = span(start, producing), waiting = ready === null ? null : span(ready, confirmed);
  return {
    planning: span(start, ready ?? confirmed), waiting, applying: span(confirmed, producing),
    total: gross === null ? null : gross - (waiting ?? 0), gross, done: producing !== null,
  };
}

// ── 規劃要求 ──

const steps = order => order.recipe.route.map(s => s.title).join('→');
export function planningMessage(index) {
  const order = ORDERS[SHOWCASE_ORDERS[index]], head = `三單連續展示第 ${index + 1} 單：${order.id} ${order.recipe.title} ${order.quantity} 件，`
    + `交期 ${order.dueMinutes} 分鐘（工序：${steps(order)}）。`;
  const rule = '展示限定：場上只留這張訂單工序需要的機型，用不到的專用機台退回庫存。不要增購、不要改訂單或交期。';
  if (!index) return `${head}請從空場地建線：先 clear_layout，再依庫存鋪軌、放手臂與機台，最後用 compare_options 比較方案。${rule}`;
  return `${head}前一批 ${SHOWCASE_ORDERS[index - 1]} 已經完成，請換線：沿用現有產線，不要清空，`
    + `用 compare_options 比較換線方案，畫面會預選推薦方案給使用者確認。${rule}`;
}

// 開發與測試用：不經 Hermes 時代替它規劃三單的工具腳本（真的 Hermes 在 P2-live 驗）。
// SO-001 從空場地建線（P2-4 的建線腳本）再比較；SO-002 退回四台專用機；SO-003 調回線割、放電與精加工。
// 每單都放一個違反展示限定的方案，展示限定在排序前把它剔掉。
const machine = (type, dock) => ({ type, dock });
const place = machines => ({ name: 'place_machines', arguments: { machines } });
export const SHOWCASE_SCRIPTS = Object.freeze({
  'SO-001': [
    ['clear_layout', {}],
    ...[['JCT-CNC', 3], ['JCT-GRIND', 3], ['JCT-WIRE', 3], ['JCT-EDM', 2]].map(([rail, docks]) =>
      ['place_tracks', { template: { kind: 'zone_hub', attach: { rail, port: 1 }, docks } }]),
    ['place_arms', { arms: [{ dock: 'SPUR-03' }, { dock: 'SPUR-08' }] }],
    ['place_machines', { machines: [machine('rough', 'SPUR-01'), machine('feature', 'SPUR-02'), machine('finish', 'SPUR-05'),
      machine('cmm', 'SPUR-06'), machine('wire', 'SPUR-07'), machine('grind', 'SPUR-11'), machine('edm', 'SPUR-10')] }],
    ['compare_options', { options: [{ label: '空場地建線（七道工序各一台）', edits: [{ name: 'run_simulation' }] }] }],
  ],
  'SO-002': [
    ['compare_options', { options: [
      { label: '退回線割、特徵加工、放電、精加工', edits: [{ name: 'remove_module', arguments: { ids: ['WIRE-01', 'CNC-FEAT-01', 'EDM-01', 'CNC-FIN-01'] } }] },
      { label: '只退回線割與放電', edits: [{ name: 'remove_module', arguments: { ids: ['WIRE-01', 'EDM-01'] } }] },
    ] }],
  ],
  'SO-003': [
    ['compare_options', { options: [
      { label: '調回線割、放電、精加工', edits: [place([machine('wire', 'SPUR-07'), machine('edm', 'SPUR-10'), machine('finish', 'SPUR-05')])] },
      { label: '連特徵加工一起調回', edits: [place([machine('wire', 'SPUR-07'), machine('edm', 'SPUR-10'), machine('finish', 'SPUR-05'),
        machine('feature', 'SPUR-02')])] },
    ] }],
  ],
});

// 方案表要預選的列：推薦裡第一個能直接選的（不增購、不是目前草稿）。推薦就是目前草稿時不用選；只剩增購時暫停。
export function presetRow(comparison) {
  const picks = comparison.rows.filter(r => r.recommended && r.trial);
  if (!picks.length) return { pause: `沒有可行的推薦方案：${comparison.recommendation.text}` };
  if (picks.some(r => r.current)) return { index: null };
  const ready = picks.find(r => !r.purchase.length);
  if (ready) return { index: ready.index };
  return { pause: `推薦方案要增購（${picks.map(r => r.label).join('、')}），展示不自動增購，請在方案表確認或重新規劃` };
}

// ── 控制器 ──
//
// phase：planning 規劃中 → confirm 等確認套用 → producing 回放中 → 下一單的 planning … → finished；
//        paused 暫停（reason 寫原因）、stopped 使用者結束。
// host（app.js 實作）：
//   beginOrder(orderId, { reset })  換新草稿；reset 時資源換回固定的預設值（只有第一單）
//   ask(orderId, index)             請規劃者規劃，回 { request } 或 { error }；結束時由 app 呼叫 settled(request, outcome)
//   pick(index)                     方案表選用這一列（寫進草稿、播動畫），回錯誤字串或 null
//   status()                        { dirty, problems, busy, appliedOrder, playbackDone, comparison }
//   play()                          從頭回放正式布局
//   ready(request)                  方案可確認（hermes-timing 記 plan_ready）
export function createShowcase({ storage, host, clock = () => performance.timeOrigin + performance.now(),
  newId = () => crypto.randomUUID(), onChange = () => {} }) {
  let state = load();

  function load() {
    try {
      const saved = JSON.parse(storage.getItem(STATE_KEY));
      if (saved && Array.isArray(saved.timeline)) return saved;
    } catch { /* 壞掉就當沒有展示 */ }
    return null;
  }
  const save = () => { try { storage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* 只留在記憶體 */ } onChange(); };
  const key = (index = state.index) => `${state.id}#${index}`;
  const at = (point, index) => mark(state.timeline, point, key(index), clock());
  const orderId = () => SHOWCASE_ORDERS[state.index];

  function pause(reason) { Object.assign(state, { phase: 'paused', reason }); save(); }
  function ask() {
    const out = host.ask(orderId(), state.index);
    if (out.error) return pause(out.error);
    Object.assign(state, { phase: 'planning', reason: null, request: out.request, settled: false });
    state.requests[state.index] = out.request;
    save();
  }
  function begin(reset = false) {
    host.beginOrder(orderId(), { reset });
    ask();
  }

  // 規劃結束、改動播完：預選推薦方案，接著看草稿能不能確認
  function review() {
    const status = host.status();
    if (status.busy) return;
    if (!state.preset) {
      state.preset = true;
      const fresh = status.comparison && status.comparison.fresh;
      if (fresh) {
        const row = presetRow(status.comparison);
        if (row.pause) return pause(row.pause);
        if (row.index !== null) {
          const error = host.pick(row.index);
          if (error) return pause(error);
          return save(); // 選用的方案在播動畫，播完再看
        }
      }
    }
    if (status.problems.length) return pause(`驗證失敗：${status.problems.join('、')}`);
    if (!status.dirty) return pause('Hermes 沒有給方案：草稿和正式布局相同');
    at('plan_ready');
    host.ready(state.request);
    Object.assign(state, { phase: 'confirm' });
    save();
  }

  function nextBatch() {
    at('batch_done', state.index + 1);
    if (state.index === SHOWCASE_ORDERS.length - 1) { Object.assign(state, { phase: 'finished' }); return save(); }
    state.index += 1;
    begin();
  }

  return {
    get state() { return state; },
    key,
    times: (index, now = clock()) => state && changeoverTimes(state.timeline, key(index), now),
    running: () => Boolean(state && !['finished', 'stopped'].includes(state.phase)),
    start() {
      state = { id: newId(), index: 0, phase: 'planning', reason: null, request: null, settled: false, preset: false,
        requests: [], records: [], timeline: [] };
      at('batch_done', 0);
      begin(true);
    },
    // 規劃者結束：Hermes 的請求答完（或失敗），或工具腳本跑完
    settled(request, { phase, error }) {
      if (!state || state.phase !== 'planning' || state.request !== request || state.settled) return;
      if (phase !== 'done') return pause(phase === 'failed' ? `Hermes 收不到規劃要求：${error}`
        : `Hermes 沒有完成規劃（${{ stopped: '已停止', error: `出錯：${error ?? '沒有說明'}`, lost: `無法續傳：${error}` }[phase] ?? phase}）`);
      Object.assign(state, { settled: true, preset: false });
      save();
      review();
    },
    // 每隔一小段時間由畫面呼叫：規劃完的看能不能確認，回放完的帶下一單
    tick() {
      if (!state) return;
      if (state.phase === 'planning' && state.settled) return review();
      if (state.phase === 'producing') {
        const status = host.status();
        if (status.playbackDone && status.appliedOrder === orderId()) nextBatch();
      }
    },
    // 使用者按了確認套用，正式布局已經換成 after；stats 是新正式布局的模擬結果（批次履歷用）
    applied(before, after, stats = null) {
      if (!state || !['planning', 'confirm', 'paused'].includes(state.phase) || after.orderId !== orderId()) return;
      at('plan_ready'); at('confirmed'); at('producing');
      state.records[state.index] = { index: state.index, key: key(), request: state.requests[state.index] ?? null,
        initial: state.index === 0, ...changeoverRecord(before, after),
        batch: stats && { pieces: stats.piecesDone, operations: stats.processCompletions, completedMinutes: Math.round(stats.completedAtMinutes * 10) / 10,
          lateMinutes: Math.max(0, Math.round((stats.completedAtMinutes - ORDERS[after.orderId].dueMinutes) * 10) / 10) } };
      Object.assign(state, { phase: 'producing', reason: null });
      save();
      host.play();
    },
    discarded() {
      if (state && ['planning', 'confirm'].includes(state.phase)) pause('方案已捨棄，按「重新規劃」再請 Hermes 規劃這一單');
    },
    retry() {
      if (state?.phase !== 'paused') return;
      begin(state.index === 0);
    },
    stop() {
      if (!state) return;
      Object.assign(state, { phase: 'stopped' });
      save();
    },
    // 重新整理後：規劃者的請求在重整前就結束了，或工具腳本被重整打斷
    resume(outcome) {
      if (state?.phase !== 'planning' || state.settled) return;
      if (outcome) this.settled(state.request, outcome);
    },
    pause,
  };
}
