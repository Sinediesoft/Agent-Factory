// 三單連續展示與換線紀錄（P2-8，主企劃 6.6、11.5.1）。不碰 DOM：畫面在 showcase-panel.js，app.js 接上草稿、正式批次與 Hermes。
//
// 流程：按一次「開始」→ 每單：換新草稿 → 請規劃者（Hermes，開發時可用工具腳本代替）規劃 → 預選推薦方案
// → 改動動畫播完、草稿通過檢查時「方案可確認」→ 使用者按一次「確認套用」→ 建正式批次、MES 確認第 1 版派工後自動開始生產
// → 批次完成（production.completed：最後一道出站、待確認交易清零）帶下一單。批次終止時暫停，不自動跳單。
// 驗證失敗、Hermes 沒給方案、推薦要增購或使用者捨棄時暫停，顯示原因，按「重新規劃」從正式布局重來。
//
// 計時（主企劃 11.5.1）用瀏覽器單調時鐘，時間點依換線代號（showcase.id#第幾單）記在 timeline，每個只記第一次，
// 所以重新整理、Hermes 重連或下一個工具呼叫都不會讓計時歸零：
//   batch_done 前批完成（第一單是按下開始，初次建線另計）→ plan_ready 方案可確認 → confirmed 按下確認套用
//   → producing 新批可生產＝下面四個裡最後完成的那個（P4-5，11.5.1「套用至可生產」），四個各自記時間：
//      layout 新布局生效（套用寫進正式布局、3D 換好）、cameras 辨識相機就緒（D7）、dispatched MES 確認第 1 版派工、
//      screens 看板與甘特圖切到新批
// 切到新批的那一刻另記切單核對（host.switchCheck），換線後對前一批注入遲到回應（host.injectStale），都給驗收匯出用。
import { ORDERS } from './config.js';
import { catalog, groupOf } from './factory-layout.js';
import { mark } from './hermes-timing.js';
import { layoutDiff, motionSchedule } from './layout-diff.js';
import { applyDraft } from './plan-state.js';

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
// total 換線總耗時（扣掉 waiting）、gross 沒扣的總時間。ready：套用至可生產的四項各自從按下確認起算（沒完成的是 null）
export const READY_POINTS = Object.freeze(['layout', 'cameras', 'dispatched', 'screens']);
export function changeoverTimes(timeline, key, now = null) {
  const at = point => timeline.find(m => m.request === key && m.point === point && m.call === null)?.at ?? null;
  const start = at('batch_done'), ready = at('plan_ready'), confirmed = at('confirmed'), producing = at('producing');
  const span = (from, to) => from === null || (to ?? now) === null ? null : (to ?? now) - from;
  const gross = span(start, producing), waiting = ready === null ? null : span(ready, confirmed);
  return {
    planning: span(start, ready ?? confirmed), waiting, applying: span(confirmed, producing),
    ready: Object.fromEntries(READY_POINTS.map(p => [p, confirmed === null || at(p) === null ? null : at(p) - confirmed])),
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

// ── 套用檢查（CR-04）──
//
// 展示中只有兩種情況能套用：confirm（確認時的草稿沒再改過），或 paused 後重新驗證通過（使用者手動修正）。
// 規劃中、批次生產中、規劃者還在改草稿、動畫或編輯中、草稿不是這一單、場上留著用不到的機型都擋下。
// 規劃時寫入的改動沒存下來的草稿（CR-07，state.lost）也擋，要重新規劃換新草稿。
// 展示沒在跑（沒開始、結束、按了停止）時不擋，一般換單仍可保留閒置機台。
const version = draft => ({ id: draft.id, revision: draft.revision });
const sameDraft = (a, b) => Boolean(a) && a.id === b.id && a.revision === b.revision;
// 同一份草稿的版號只會加（捨棄會換新 id），比展示用過的版本小，就是之後的寫入沒存下來（存檔失敗後重新整理）
const behind = (held, draft) => Boolean(held) && held.id === draft.id && draft.revision < held.revision;
export function applyBlock(state, status) {
  if (!state || ['finished', 'stopped'].includes(state.phase)) return null;
  const order = SHOWCASE_ORDERS[state.index];
  if (state.phase === 'planning') return '三單展示：規劃還沒結束，方案可確認後才能套用';
  if (state.phase === 'producing') return `三單展示：${order} 的批次還沒完成，完成後才換下一單`;
  if (state.lost && state.lost === status.draft.id) return '三單展示：這份草稿少了規劃時寫入的改動，按「重新規劃」重來這一單';
  if (status.planning) return '三單展示：規劃者還在改草稿';
  if (status.busy) return '改動動畫播完、擺放結束才能套用';
  if (status.draft.orderId !== order) return `三單展示：這一單是 ${order}，草稿是 ${status.draft.orderId}`;
  if (state.phase === 'confirm' && !sameDraft(state.confirmed, status.draft)) return '三單展示：確認後草稿又改了，重新檢查後才能套用';
  return showcaseProblem(status.draft.layout, order) ?? status.problems[0] ?? null;
}

// 正式套用入口：套用按鈕只走這裡。先過展示的檢查與 applyDraft，全過才 commit（呼叫端換掉 plan、重畫），
// 最後通知展示記換線紀錄、等批次就緒後開始生產。被擋下時 plan 原封不動，problems 是原因。
// production 是正式批次的驅動端（production-driver.js）：批次生產中或停線時不能換布局。
export function applyPlan(plan, { showcase = null, production = null, commit = () => {}, now } = {}) {
  const blocked = production?.applyBlock() ?? showcase?.applyBlock();
  if (blocked) return { plan, problems: [blocked] };
  const out = applyDraft(plan, { now });
  if (out.problems) return out;
  commit(out);
  showcase?.applied(plan.applied, out.plan.applied, out.result.run.stats);
  return out;
}

// ── 控制器 ──
//
// phase：planning 規劃中 → confirm 等確認套用 → producing 批次生產中 → 下一單的 planning … → finished；
//        paused 暫停（reason 寫原因）、stopped 使用者結束。
// host（app.js 實作）：
//   beginOrder(orderId, { reset })  換新草稿；reset 時資源換回固定的預設值（只有第一單）
//   ask(orderId, index)             請規劃者規劃，回 { request } 或 { error }；結束時由 app 呼叫 settled(request, outcome)
//   pick(index)                     方案表選用這一列（寫進草稿、播動畫），回錯誤字串或 null
//   status()                        { dirty, problems, busy, planning, draft, appliedOrder, batch, comparison }
//                                   planning：規劃者（Hermes 或工具腳本）還在跑；draft：目前的草稿（plan-state.js 的 Draft）
//                                   batch：目前的正式批次 { id, orderId, status, published, cameras, screens } 或 null
//                                   （cameras：辨識相機就緒；screens：看板與甘特圖已經切到這一批）
//   produce()                       這一單的批次第 1 版派工確認後自動開始生產
//   switchCheck()                   切到新批那一刻各畫面的狀態（evidence.js 的 switchProblems 看的形狀），沒有時回 null
//   injectStale(runId)              開發用：對前一批送遲到的辨識與 MES 重送，回 Promise<結果>（production-driver.js）
// 套用後 app 建好批次要呼叫 bound(runId, orderId)：展示只認這一批的完成，不會把同訂單的舊批當成完成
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
  // 規劃時寫入的改動沒存下來（CR-07）：記下這份草稿，重新規劃換新草稿之前都不能套用
  function lose(reason) { state.lost = host.status().draft.id; pause(reason); }
  function ask() {
    const out = host.ask(orderId(), state.index);
    if (out.error) return pause(out.error);
    Object.assign(state, { phase: 'planning', reason: null, request: out.request, settled: false });
    state.requests[state.index] = out.request;
    save();
  }
  function begin(reset = false) {
    Object.assign(state, { held: null, lost: null });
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
          state.held = version(host.status().draft);
          return save(); // 選用的方案在播動畫，播完再看
        }
      }
    }
    if (status.problems.length) return pause(`驗證失敗：${status.problems.join('、')}`);
    if (!status.dirty) return pause('Hermes 沒有給方案：草稿和正式布局相同');
    const idle = showcaseProblem(status.draft.layout, orderId());
    if (idle) return pause(idle);
    // 方案可確認只記第一次：確認後改草稿、重新檢查再回到 confirm 不算新的規劃
    const first = !state.timeline.some(m => m.request === key() && m.point === 'plan_ready');
    at('plan_ready');
    if (first) host.ready(state.request);
    // 記下確認的是哪一版草稿：之後草稿又改，這次確認就失效（CR-04）
    const confirmed = version(status.draft);
    Object.assign(state, { phase: 'confirm', confirmed, held: confirmed });
    save();
  }

  // 這一單綁定的批次：相機、派工、畫面都換好就是新批可生產；完成帶下一單；終止就暫停
  function followBatch() {
    const batch = host.status().batch;
    if (!state.runId || batch?.id !== state.runId) return;
    ready(batch);
    if (batch.status === 'completed') return nextBatch();
    if (batch.status === 'terminated') pause(`${orderId()} 的批次 ${batch.id} 已終止，按「重新規劃」重來這一單`);
  }

  // 套用至可生產的四項各記第一次；都到了，producing 記在最後那一項的時間（不是看到的時間）
  function ready(batch) {
    const when = point => state.timeline.find(m => m.request === key() && m.point === point && m.call === null)?.at ?? null;
    if (when('producing') !== null) return;
    const reached = { cameras: batch.cameras, dispatched: batch.published >= 1, screens: batch.screens };
    const fresh = Object.keys(reached).filter(p => reached[p] && when(p) === null);
    if (!fresh.length) return;
    for (const point of fresh) at(point);
    if (fresh.includes('screens')) state.records[state.index] = { ...state.records[state.index], switch: host.switchCheck?.() ?? null };
    if (READY_POINTS.every(p => when(p) !== null)) mark(state.timeline, 'producing', key(), Math.max(...READY_POINTS.map(when)));
    save();
  }

  // 換線之後（第 2、3 單）對前一批注入遲到的辨識與 MES 回應（11.5.2 兩次切單），結果記進這一單的換線紀錄
  function injectStale(index) {
    const previous = state.records[index - 1]?.runId, id = state.id;
    if (!index || !previous || !host.injectStale) return;
    host.injectStale(previous).then(result => {
      if (state?.id !== id || !state.records[index]) return;
      state.records[index] = { ...state.records[index], stale: result };
      save();
    });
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
      if (phase !== 'done') return (phase === 'lost' ? lose : pause)(phase === 'failed' ? `Hermes 收不到規劃要求：${error}`
        : `Hermes 沒有完成規劃（${{ stopped: '已停止', error: `出錯：${error ?? '沒有說明'}`, lost: `無法續傳：${error}` }[phase] ?? phase}）`);
      Object.assign(state, { settled: true, preset: false });
      save();
      review();
    },
    // 每隔一小段時間由畫面呼叫：規劃完的看能不能確認，批次完成的帶下一單
    tick() {
      if (!state) return;
      // 草稿比展示選用或確認過的版本舊：那次寫入沒存下來，不拿舊草稿重新檢查（CR-07）
      if (['planning', 'confirm'].includes(state.phase) && state.held) {
        const draft = host.status().draft;
        if (behind(state.held, draft)) {
          return lose(`草稿沒有存下來：展示用的是 r${state.held.revision}，重新整理後草稿是 r${draft.revision}，按「重新規劃」重來這一單`);
        }
      }
      if (state.phase === 'planning' && state.settled) return review();
      // 確認後草稿又改了：退回規劃完成的狀態重新檢查（不重新預選），通過就以新版號回到 confirm
      if (state.phase === 'confirm' && !sameDraft(state.confirmed, host.status().draft)) {
        Object.assign(state, { phase: 'planning', settled: true, preset: true, confirmed: null });
        return review();
      }
      if (state.phase === 'producing') followBatch();
    },
    applyBlock: () => applyBlock(state, host.status()),
    // applyPlan 通過檢查、正式布局已經換成 after；stats 是新正式布局的模擬結果（批次履歷用）
    applied(before, after, stats = null) {
      if (!state || !['confirm', 'paused'].includes(state.phase) || after.orderId !== orderId()) return;
      at('plan_ready'); at('confirmed'); at('layout');
      const confirms = (state.records[state.index]?.confirms ?? 0) + 1;
      state.records[state.index] = { index: state.index, key: key(), request: state.requests[state.index] ?? null, confirms,
        initial: state.index === 0, ...changeoverRecord(before, after),
        batch: stats && { pieces: stats.piecesDone, operations: stats.processCompletions, completedMinutes: Math.round(stats.completedAtMinutes * 10) / 10,
          lateMinutes: Math.max(0, Math.round((stats.completedAtMinutes - ORDERS[after.orderId].dueMinutes) * 10) / 10) } };
      Object.assign(state, { phase: 'producing', reason: null, confirmed: null, runId: null });
      save();
      host.produce();
    },
    // app 為這一單建好正式批次（套用之後）：記下批次代號，之後只看這一批
    bound(runId, appliedOrder) {
      if (state?.phase !== 'producing' || state.runId || appliedOrder !== orderId()) return;
      state.runId = runId;
      state.records[state.index] = { ...state.records[state.index], runId };
      save();
      injectStale(state.index);
      followBatch();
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
