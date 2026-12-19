// 甘特圖（P3-4，主企劃 7.1、9.4）。ganttModel 是純函式，drawGantt／moveGantt 只畫 DOM。
// 機台、手臂、交接台各一列。沒有批次時畫預排（草稿試算或正式布局）；有批次時預排淡色、實績（進站到出站）實色，
// 加工色條左端是辨識標記，兩端是 MES 記號，確認前空心。
// 改排後（P3-6）每一版在生效時刻畫一條分隔線：之前是舊版的實績，之後是新版；隔離件被取消的工序畫刪除線。可以切回看舊版。
import { operationsOf } from './production-run.js';
import { operationProgress, operationsSeen, revisionOf } from './production-board.js';

// type GanttModel = { heading, durationTicks, batch: boolean, revision, revisions: number[], dividers: Divider[], rows: Row[] }
// type Divider = { tick, revision }                          第 revision 版從 tick 起生效
// type Row = { id, kind: 'station' | 'arm' | 'handoff', bars: Bar[], ops: Op[] }
// type Bar = { start, end, category, label }                 搬運（手臂）、停放（交接台）
// type Op  = { id, piece, step, start, end, actual, recognition, mesIn, mesOut, cancelled }   加工（機台），進度見 operationProgress
// view：批次帳 GET /runs/{id} 的結果，null 時只有預排。revision：要看第幾版（預設生效中的版本）；sim 要是那一版的時刻表
export function ganttModel(config, sim, view = null, { revision = null } = {}) {
  const effective = view && revisionOf(view);
  const shown = view && (view.run.revisions.find(r => r.revision === revision && r.revision <= effective.revision) ?? effective);
  // 看生效中的版本時，舊版有、這一版沒有的工序（隔離件取消的）照舊版的位置畫成刪除線
  const listed = !view ? operationsOf(sim).map(op => ({ op, cancelled: false }))
    : shown === effective ? operationsSeen(view) : shown.operations.map(op => ({ op, cancelled: false }));
  const blank = { actual: 'none', recognition: null, mesIn: null, mesOut: null };
  const stations = Object.keys(config.stations).map(id => ({ id, kind: 'station', bars: [],
    ops: listed.filter(({ op }) => op.station === id).map(({ op, cancelled }) => ({ id: op.id, piece: op.piece, step: op.step,
      start: op.start, end: op.end, ...(view ? operationProgress(view, op) : blank), cancelled })) }));
  const arms = Object.keys(config.armPlacements).map(id => ({ id, kind: 'arm', ops: [],
    bars: sim.tasks.filter(t => t.arm === id).map(t => ({ start: t.accepted, end: t.finished, category: 'travel',
      label: `${t.piece} ${t.source} → ${t.dest}` })) }));
  // 交接台：工件放上到被取走
  const handoffOf = location => config.handoffFaces?.[location];
  const handoffs = (config.handoffs ?? []).map(h => {
    const bars = [], open = new Map();
    for (const e of sim.events) {
      if (e.type === 'placed' && handoffOf(e.dest) === h.id) open.set(e.piece, e.tick);
      else if (e.type === 'picked' && handoffOf(e.source) === h.id && open.has(e.piece)) {
        bars.push({ start: open.get(e.piece), end: e.tick, category: 'dwell', label: `${e.piece} 停在 ${h.id}` });
        open.delete(e.piece);
      }
    }
    return { id: h.id, kind: 'handoff', bars, ops: [] };
  });
  const heading = !view ? '預排時刻表' : `批次 ${view.run.id} · ${view.run.orderId} · 第 ${shown.revision} 版`
    + (shown === effective ? '' : `（回看，生效中是第 ${effective.revision} 版）`);
  const revisions = view ? view.run.revisions.filter(r => r.revision <= effective.revision) : [];
  return { heading, batch: Boolean(view), durationTicks: view ? shown.durationTicks : sim.durationTicks,
    revision: shown?.revision ?? null, revisions: revisions.map(r => r.revision),
    dividers: revisions.filter(r => r.revision > 1 && r.revision <= shown.revision).map(r => ({ tick: r.effectiveTick, revision: r.revision })),
    rows: [...stations, ...arms, ...handoffs] };
}

// 數量（測試與瀏覽器驗收用）：預排、實績、各種辨識標記與 MES 記號
export function ganttCounts(model) {
  const ops = model.rows.flatMap(r => r.ops), count = (key, value) => ops.filter(op => op[key] === value).length;
  return { planned: ops.filter(op => !op.cancelled).length, cancelled: ops.filter(op => op.cancelled).length, dividers: model.dividers.length,
    actual: ops.filter(op => op.actual !== 'none').length, done: count('actual', 'done'),
    recognition: { match: count('recognition', 'match'), mismatch: count('recognition', 'mismatch'),
      warn: count('recognition', 'warn'), pending: count('recognition', 'pending') },
    mesIn: count('mesIn', 'confirmed'), mesOut: count('mesOut', 'confirmed'),
    travel: model.rows.filter(r => r.kind === 'arm').reduce((n, r) => n + r.bars.length, 0) };
}

// ---- DOM ----
const REC_TEXT = { match: '辨識一致', mismatch: '確認錯件', warn: '無法確認', pending: '等辨識結果' };
const MES_TEXT = { confirmed: '已確認', pending: '待確認' };
const place = (node, start, end, total) => {
  node.style.left = `${start / total * 100}%`;
  node.style.width = `${Math.max(0.3, (end - start) / total * 100)}%`;
};

// 整張重畫；model 沒變就不動（回傳 false）。format 把 tick 換成時刻字串；onPick(piece) 點了加工色條；
// onRevision(n) 點了版本切換
export function drawGantt(root, model, { format, onPick, onRevision = () => {}, problem = null }) {
  const key = problem ?? JSON.stringify(model);
  if (root.dataset.key === key) return false;
  root.dataset.key = key;
  root.replaceChildren();
  if (problem) { root.textContent = problem; return true; }
  root.dataset.batch = String(model.batch);
  const title = document.createElement('div');
  title.className = 'gantt-heading';
  title.append(model.heading);
  if (model.revisions.length > 1) {
    const switcher = document.createElement('span');
    switcher.className = 'gantt-revisions';
    for (const n of model.revisions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.revision = n;
      button.textContent = `第 ${n} 版`;
      button.setAttribute('aria-pressed', String(n === model.revision));
      switcher.append(button);
    }
    title.append(switcher);
  }
  root.append(title);
  const total = model.durationTicks || 1;
  for (const row of model.rows) {
    const line = document.createElement('div');
    line.className = `gantt-row ${row.kind}`;
    const label = document.createElement('label');
    label.textContent = row.id;
    const track = document.createElement('div');
    track.className = 'gantt-track';
    for (const b of row.bars) {
      const bar = document.createElement('i');
      bar.className = `gantt-bar ${b.category}`;
      place(bar, b.start, b.end, total);
      bar.title = `${b.label} · ${format(b.start)}–${format(b.end)}`;
      track.append(bar);
    }
    for (const op of row.ops) {
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = `gantt-op actual-${op.actual}${op.cancelled ? ' cancelled' : ''}`;
      bar.dataset.piece = op.piece;
      place(bar, op.start, op.end, total);
      bar.title = [`${op.id} · ${format(op.start)}–${format(op.end)}`, op.cancelled && '已取消（工件隔離）', op.recognition && REC_TEXT[op.recognition],
        op.mesIn && `進站${MES_TEXT[op.mesIn]}`, op.mesOut && `出站${MES_TEXT[op.mesOut]}`].filter(Boolean).join(' · ');
      if (model.batch) {
        const fill = document.createElement('i');
        fill.className = 'gantt-actual';
        if (op.actual === 'running') { fill.dataset.start = op.start; fill.dataset.end = op.end; }
        bar.append(fill);
        if (op.recognition) bar.append(mark(`gantt-rec ${op.recognition}`));
        if (op.mesIn) bar.append(mark(`gantt-mes in ${op.mesIn}`));
        if (op.mesOut) bar.append(mark(`gantt-mes out ${op.mesOut}`));
      }
      track.append(bar);
    }
    for (const d of model.dividers) {
      const line = document.createElement('i');
      line.className = 'gantt-divider';
      line.style.left = `${d.tick / total * 100}%`;
      line.title = `第 ${d.revision} 版從 ${format(d.tick)} 起生效`;
      track.append(line);
    }
    const cursor = document.createElement('i');
    cursor.className = 'gantt-cursor';
    track.append(cursor);
    line.append(label, track);
    root.append(line);
  }
  root.onclick = e => {
    const version = e.target.closest('[data-revision]');
    if (version) return onRevision(Number(version.dataset.revision));
    const bar = e.target.closest('.gantt-op');
    if (bar) onPick(bar.dataset.piece);
  };
  return true;
}
const mark = cls => {
  const node = document.createElement('i');
  node.className = cls;
  return node;
};

// 每幀：游標與進行中加工的實績長度
export function moveGantt(root, tick, durationTicks) {
  const total = durationTicks || 1;
  for (const cursor of root.querySelectorAll('.gantt-cursor')) cursor.style.left = `${Math.min(tick, total) / total * 100}%`;
  for (const fill of root.querySelectorAll('.gantt-actual[data-start]')) {
    const start = Number(fill.dataset.start), end = Number(fill.dataset.end);
    fill.style.width = `${Math.max(0, Math.min(1, (tick - start) / (end - start))) * 100}%`;
  }
}
