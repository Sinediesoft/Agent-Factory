import { DEMO, secondsToTicks, ticksToSeconds, branchFor } from './config.js';

import { makeTrackLayout, stationRailPath, logisticsPath } from './track-layout.js';
import { networkPhases } from './rail-network.js';

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const isMachine = (id, c) => Boolean(c.stations[id]);
// 交接台的進料面（XFER-01@A）屬於交接台；其他地點自己就是持有者
const holderOf = (location, c) => c.handoffFaces?.[location] ?? location;
const gripName = { ROUGH: '粗加工爪', PROTECT: '保護爪' };
// 送進第 stage 道工序用那道的爪；做完全部工序送成品入庫，用最後一道的爪。
const toolKind = (stage, c) => (c.recipe.route[stage] ?? c.recipe.route.at(-1)).gripper;
export class ResourceCalendar {
  constructor() { this.intervals = new Map(); }
  clone() {
    const copy = new ResourceCalendar();
    copy.intervals = new Map([...this.intervals].map(([key, rows]) => [key, rows.map(row => ({ ...row }))]));
    return copy;
  }
  overlaps(resource, start, end) {
    return (this.intervals.get(resource) || []).find(x => start < x.end && x.start < end);
  }
  earliest(resources, start, duration) {
    let tick = start;
    for (let n = 0; n < 100000; n++) {
      let next = tick;
      for (const resource of resources) {
        const hit = this.overlaps(resource, tick, tick + duration);
        if (hit) next = Math.max(next, hit.end);
      }
      if (next === tick) return tick;
      tick = next;
    }
    throw new Error('Resource calendar did not converge');
  }
  book(resources, start, end, owner) {
    if (end <= start) throw new Error('Empty reservation');
    for (const resource of resources) {
      if (this.overlaps(resource, start, end)) throw new Error(`Double booking ${resource}`);
    }
    for (const resource of resources) {
      const rows = this.intervals.get(resource) || [];
      rows.push({ start, end, owner });
      rows.sort((a, b) => a.start - b.start);
      this.intervals.set(resource, rows);
    }
  }
  // Plans the complete route before any segment is entered. No waiting in a segment boundary.
  bookRoute(phases, ready, owner) {
    let start = ready;
    for (let n = 0; n < 100000; n++) {
      let cursor = start;
      let pushed = start;
      for (const phase of phases) {
        for (const resource of phase.resources) {
          const hit = this.overlaps(resource, cursor, cursor + phase.ticks);
          if (hit) pushed = Math.max(pushed, hit.end - (cursor - start));
        }
        cursor += phase.ticks;
      }
      if (pushed === start) {
        cursor = start;
        for (const phase of phases) {
          this.book(phase.resources, cursor, cursor + phase.ticks, owner);
          cursor += phase.ticks;
        }
        return start;
      }
      start = pushed;
    }
    throw new Error('Route calendar did not converge');
  }
}

export function routePhases(from, to, config = DEMO, layout = config.railNetwork??makeTrackLayout(config)) {
  if (from === to) return [];
  if(config.railNetwork)return networkPhases(from,to,config);
  const a = branchFor(from, config), b = branchFor(to, config);
  const speed = config.travelSpeedMps;
  const travel = (label, fromPoint, toPoint, resources, extraSeconds = 0, category = 'travel') => ({
    label, from: fromPoint, to: toPoint, resources, category,
    ticks: secondsToTicks(distance(fromPoint, toPoint) / speed + extraSeconds, config),
  });
  const junction = zone => layout.branches.find(branch => branch.id === zone).paths[0].at(-1);
  function dockTravel(start, end, zone) {
    const path = zone==='LOGISTICS' ? logisticsPath(layout,start,end) : stationRailPath(layout,start,end,zone);
    const length = path.slice(1).reduce((sum,p,i) => sum + distance(path[i],p), 0);
    const ring = layout.rings.find(r => r.id === zone);
    const onRing = p => ring && Math.abs(distance(p,ring.center)-ring.radiusM)<1e-6;
    const occupied = new Set();
    for (let i=1; i<path.length; i++) {
      const a=path[i-1], b=path[i];
      if (!onRing(a) || !onRing(b)) continue;
      const angle=Math.atan2((a[1]+b[1])/2-ring.center[1], (a[0]+b[0])/2-ring.center[0]);
      const quadrant=Math.floor(((angle+2*Math.PI)%(2*Math.PI))/(Math.PI/2));
      occupied.add(`ring:${zone}:${quadrant}`);
    }
    // Only one carriage can pass through the common turnout and feeder at a time.
    const resources = [...occupied, `feeder:${zone}`];
    for (const id of [start,end]) if (id !== zone) resources.push(`dock:${id}`);
    return {label: `${start} → ${end} 軌道移動`, category:'travel', resources,
      path, from:path[0], to:path.at(-1), ticks:secondsToTicks(length/speed,config),
      departingDock:start!==zone, frontFrom:config.stations[start] ? start : null, frontTo:config.stations[end] ? end : null};
  }
  if (a === b) return [dockTravel(from,to,a)];
  const phases = [];
  const turn = config.turntable;
  phases.push(dockTravel(from,a,a));
  phases.push(travel(`${a} 支軌出區`, junction(a), config.branchPoints[a], [`branch:${a}`,`turntable:${a}`,`feeder:${a}`], turn.enterS + turn.settleS, 'branch'));
  phases.push({ label: `${a} 轉盤定位與清空`, from: config.branchPoints[a], to: config.branchPoints[a],
    resources: [`branch:${a}`, `turntable:${a}`, `feeder:${a}`], category: 'turntable',
    ticks: secondsToTicks(turn.rotateS + turn.confirmS + turn.clearS, config) });
  const order = config.branchOrder;
  let i = order.indexOf(a), goal = order.indexOf(b);
  if (i < 0 || goal < 0) throw new Error('Unknown branch');
  while (i !== goal) {
    const j = (i + 1) % order.length;
    phases.push(travel(`主環 ${order[i]} → ${order[j]}`, config.branchPoints[order[i]],
      config.branchPoints[order[j]], [`main:${i}`,`turntable:${order[i]}`,`turntable:${order[j]}`]));
    i = j;
  }
  phases.push({ label: `${b} 轉盤進區定位`, from: config.branchPoints[b], to: config.branchPoints[b],
    resources: [`branch:${b}`, `turntable:${b}`, `feeder:${b}`], category: 'turntable',
    ticks: secondsToTicks(turn.enterS + turn.settleS + turn.rotateS + turn.confirmS, config) });
  phases.push(travel(`${b} 支軌進區並清空`, config.branchPoints[b], junction(b),
    [`branch:${b}`,`turntable:${b}`,`feeder:${b}`], turn.clearS, 'branch'));
  phases.push(dockTravel(b,to,b));
  const heading = leg => -Math.atan2(leg.to[1]-leg.from[1],leg.to[0]-leg.from[0]);
  for(const [index,leg] of phases.entries()) if(leg.category==='turntable') {
    leg.yawStart=heading(phases[index-1]);
    const delta=heading(phases[index+1])-leg.yawStart;
    leg.yawTravel=Math.atan2(Math.sin(delta),Math.cos(delta));
  }
  return phases;
}

function actionsFor(id, mode, config) {
  const c = config.cnc, o = config.other, s = config.storage;
  if (!isMachine(id, config)) return mode === 'pick'
    ? [['伸向料槽', s.reachS], ['夾爪夾緊', s.gripS], ['抽出工件', s.extractS], ['退出料槽', s.retreatS]]
    : [['伸向料槽', s.reachS], ['放妥工件', s.placeS], ['夾爪張開', s.releaseS], ['退出料槽', s.retreatS]];
  if (config.stations[id].type !== 'CNC') return mode === 'pick'
    ? [['開護罩', o.guardOpenS], ['鬆開治具', o.fixtureS], ['手臂伸入', o.reachS], ['夾爪夾緊', o.gripS], ['抽出工件', o.extractS], ['手臂退出', o.retreatS], ['關護罩', o.guardCloseS]]
    : [['開護罩', o.guardOpenS], ['手臂伸入', o.reachS], ['放妥工件', o.placeS], ['夾爪張開', o.releaseS], ['手臂退出', o.retreatS], ['夾緊治具', o.fixtureS], ['關護罩', o.guardCloseS]];
  return mode === 'pick'
    ? [['開門', c.doorOpenS], ['治具鬆開', c.fixtureReleaseS], ['手臂伸入', c.reachInS], ['夾爪夾緊', c.gripCloseS], ['抽出工件', c.extractS], ['手臂退出', c.retreatS], ['關門', c.doorCloseS]]
    : [['開門', c.doorOpenS], ['手臂伸入', c.reachInS], ['精定位', c.alignS], ['放置工件', c.placeS], ['夾爪張開', c.gripOpenS], ['手臂退出', c.retreatS], ['治具夾緊', c.fixtureClampS], ['關門', c.doorCloseS]];
}

// options.isolate（P3-6，計畫 D4）：[{ piece, tick }]，正式批次停線時隔離的工件。工件在那個 tick 剛放進機台（加工前）
// 或剛加工完，就人工取出、機台當下空出，之後照常派工。同一份輸入重跑，tick 之前的事件與派出的任務逐筆不變。
// 結果的 isolated 列出實際隔離了哪些（piece、tick、machine、at: 'start' 加工前 | 'end' 加工後），沒對上的不會出現
export function buildSimulation(config = DEMO, options = {}) {
  const quantity = options.quantity ?? config.recipe.quantity;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > config.stockCapacity.RAW) throw new Error('工單件數超出 RAW 示範容量');
  const layout = config.railNetwork??makeTrackLayout(config);
  const calendar = new ResourceCalendar();
  const spans = [], events = [], tasks = [], agenda = [];
  // claim：工件已預約、還沒送到的最終目的地（跨軌道組時，中途停在交接台也保留著）
  const pieces = Array.from({ length: quantity }, (_, i) => ({ id: `P${String(i + 1).padStart(2, '0')}`, stage: 0, location: 'RAW', reserved: false, done: false, isolated: false, claim: null }));
  const isolateAt = (piece, tick) => (options.isolate ?? []).some(x => x.piece === piece.id && x.tick === tick);
  const isolated = [];
  function isolate(piece, machine, at) {
    machine.piece = null; machine.reserved = false; machine.status = 'idle';
    piece.isolated = true; piece.location = 'ISOLATED';
    isolated.push({ piece: piece.id, tick: clock, machine: machine.id, at });
    addEvent(clock, 'isolated', { piece: piece.id, machine: machine.id, stage: piece.stage, at });
  }
  const machines = Object.fromEntries(Object.keys(config.stations).map(id => [id, { id, piece: null, reserved: false, status: 'idle' }]));
  const stock = { RAW: quantity, WIP: 0, FG: 0 };
  const stockReserved = { RAW: 0, WIP: 0, FG: 0 };
  const arms = Object.fromEntries(Object.entries(config.armStart).map(([id,location]) => [id, { id, location, tool: null, busy: false }]));
  const toolDock=id=>config.armToolDock?.[id]??(id==='R1'?'T1':'T2');
  // 軌道組（P2-3）。沒有分組資料的設定（DEMO）全部在同一組
  const netOf = location => config.locationNetwork?.[location] ?? 'NET-1';
  const armNet = id => config.armNetwork?.[id] ?? 'NET-1';
  const handoffs = Object.fromEntries((config.handoffs ?? []).filter(h => config.handoffFaces?.[h.faces[0].location])
    .map(h => [h.id, { ...h, piece: null, reserved: null }]));
  const pickupFaces = piece => handoffs[piece.location]
    ? handoffs[piece.location].faces.map(f => ({ location: f.location, network: f.network }))
    : [{ location: piece.location, network: netOf(piece.location) }];
  const tools = config.tools.map(t => ({ ...t, heldBy: null, reservedBy: null }));
  let nextTask = 1, clock = 0, lastTick = 0, dispatches = 0;
  const addEvent = (tick, type, data = {}) => { events.push({ tick, type, ...data }); lastTick = Math.max(lastTick, tick); };
  const addSpan = (span) => { spans.push(span); lastTick = Math.max(lastTick, span.end); };
  const addAgenda = (tick, type, data) => { agenda.push({ tick, type, ...data }); agenda.sort((x, y) => x.tick - y.tick || (x.type === 'task_finish' ? -1 : 1)); };
  const addWait = (start, end, arm, taskId, reason, piece) => {
    if (end > start) addSpan({ start, end, category: 'wait', label: reason, arm, taskId, piece, resources: [] });
  };
  const actionTotalTicks = (id, mode) => actionsFor(id, mode, config)
    .reduce((sum, [, seconds]) => sum + secondsToTicks(seconds, config),
      secondsToTicks(config.dock.approachS + config.dock.reverseS, config));
  function scheduleRoute(arm, task, from, to, ready) {
    const phases = routePhases(from, to, config, layout);
    if (!phases.length) return ready;
    const routeStart = calendar.bookRoute(phases, ready, task.id);
    addWait(ready, routeStart, arm.id, task.id, '通道 / 轉盤資源等待', task.piece);
    let cursor = routeStart;
    for (const phase of phases) {
      addSpan({ ...phase, start: cursor, end: cursor + phase.ticks, arm: arm.id, taskId: task.id, piece: task.piece });
      cursor += phase.ticks;
    }
    return cursor;
  }
  function scheduleActions(id, mode, arm, task, ready) {
    const actions = actionsFor(id, mode, config);
    const total = actionTotalTicks(id, mode);
    const resources = [`dock:${id}`, `sweep:${id}`];
    const start = calendar.earliest(resources, ready, total);
    calendar.book(resources, start, start + total, task.id);
    addWait(ready, start, arm.id, task.id, `${id} 停靠位等待`, task.piece);
    let cursor = start;
    const all = [['前進入停靠位', config.dock.approachS], ...actions, ['原路倒退退出', config.dock.reverseS]];
    for (const [label, seconds] of all) {
      const end = cursor + secondsToTicks(seconds, config);
      addSpan({ start: cursor, end, category: 'action', label: `${id} · ${label}`, arm: arm.id,
        taskId: task.id, piece: task.piece, station: id, action: label, mode, resources });
      cursor = end;
    }
    return { start, end: cursor };
  }
  const availableTool = (dock,kind) => tools.find(t=>t.kind===kind && (!t.dock || t.dock===dock) && !t.heldBy && !t.reservedBy);
  function scheduleTool(arm, task, needed, ready) {
    if (arm.tool?.kind === needed) return ready;
    const dock = toolDock(arm.id);
    const tool = availableTool(dock,needed);
    if (!tool) throw new Error(`No free ${needed} gripper`);
    const old = arm.tool;
    let cursor = scheduleRoute(arm, task, arm.location, dock, ready);
    const steps = old ? [['卸下舊爪', config.tool.removeS], ['裝上新爪', config.tool.installS], ['工具確認', config.tool.verifyS]]
      : [['首次裝爪', config.tool.installS], ['工具確認', config.tool.verifyS]];
    const total = steps.reduce((sum, [, seconds]) => sum + secondsToTicks(seconds, config), 0);
    const resources = [`dock:${dock}`, `tool:${tool.id}`, `slot:${tool.slot}`];
    if (old) resources.push(`tool:${old.id}`, `slot:${old.slot}`);
    const start = calendar.earliest(resources, Math.max(cursor,tool.availableFrom??0), total);
    calendar.book(resources, start, start + total, task.id);
    addWait(cursor, start, arm.id, task.id, '換爪位 / 工具等待', task.piece);
    cursor = start;
    for (const [label, seconds] of steps) {
      const end = cursor + secondsToTicks(seconds, config);
      addSpan({ start: cursor, end, category: 'tool', label: `${dock} · ${label}`, arm: arm.id,
        taskId: task.id, piece: task.piece, station:dock, action:label, tool: tool.id, oldTool: old?.id ?? null, resources });
      cursor = end;
    }
    addEvent(cursor, 'tool_changed', { arm: arm.id, tool: tool.id, oldTool: old?.id ?? null, taskId: task.id });
    if (old) {old.heldBy=null;old.availableFrom=cursor;}
    tool.reservedBy = arm.id;
    tool.heldBy = arm.id;
    tool.reservedBy = null;
    arm.tool = tool;
    arm.location = dock;
    return cursor;
  }
  function targetFor(piece) {
    if (piece.stage >= config.recipe.route.length) return stock.FG + stockReserved.FG < config.stockCapacity.FG ? 'FG' : null;
    const step = config.recipe.route[piece.stage];
    const available = step.machines.filter(id => !machines[id].piece && !machines[id].reserved);
    return available[0] ?? null;
  }
  // 這一段搬運：從工件所在處取件，放到最終目的地；不在同一組軌道時先放到往那裡的交接台。
  // 交接台占用或已預約時回傳 blocked，給死鎖報告用。
  function leg(piece, final) {
    let blocked = null;
    for (const from of pickupFaces(piece)) {
      if (netOf(final) === from.network) return { source: from.location, dest: final, network: from.network };
      const hop = config.handoffRoute?.[from.network]?.[netOf(final)];
      if (!hop || hop === piece.location) continue;
      const h = handoffs[hop];
      if (h.piece || h.reserved) { blocked ??= { handoff: hop, by: h.piece?.id ?? h.reserved }; continue; }
      return { source: from.location, dest: h.faces.find(f => f.network === from.network).location, network: from.network, via: hop };
    }
    return { blocked };
  }
  function finalFor(piece) {
    if (piece.claim) return { final: piece.claim.dest, buffered: piece.claim.buffered };
    const dest = targetFor(piece);
    if (dest && dest !== piece.location) return { final: dest, buffered: false };
    if (isMachine(piece.location, config) && stock.WIP + stockReserved.WIP < config.stockCapacity.WIP)
      return { final: 'WIP', buffered: true };
    return null;
  }
  function candidates() {
    const result = [];
    for (const piece of pieces) {
      if (piece.done || piece.isolated || piece.reserved) continue;
      if (isMachine(piece.location, config) && machines[piece.location].status !== 'ready') continue;
      const target = finalFor(piece), step = target && leg(piece, target.final);
      if (step?.source) result.push({ piece, ...target, ...step });
    }
    result.sort((a, b) => b.piece.stage - a.piece.stage || Number(a.buffered) - Number(b.buffered)
      || (a.piece.location === 'WIP' ? -1 : 0) - (b.piece.location === 'WIP' ? -1 : 0)
      || a.piece.id.localeCompare(b.piece.id));
    return result;
  }
  function armEstimate(arm, candidate) {
    const need = toolKind(candidate.piece.stage, config);
    const trial = calendar.clone();
    let cursor = clock, location = arm.location;
    const trialRoute = (from, to) => {
      const phases = routePhases(from, to, config, layout);
      if (!phases.length) return;
      const start = trial.bookRoute(phases, cursor, `trial:${arm.id}`);
      cursor = start + phases.reduce((sum, phase) => sum + phase.ticks, 0);
    };
    if (arm.tool?.kind !== need) {
      const dock = toolDock(arm.id);
      trialRoute(location, dock);
      const tool = availableTool(dock,need);
      if (!tool) return { arm, tick: Infinity, changes: 1 };
      const duration = secondsToTicks((arm.tool ? config.tool.removeS : 0) + config.tool.installS + config.tool.verifyS, config);
      const resources = [`dock:${dock}`, `tool:${tool.id}`, `slot:${tool.slot}`];
      if (arm.tool) resources.push(`tool:${arm.tool.id}`, `slot:${arm.tool.slot}`);
      cursor = trial.earliest(resources, Math.max(cursor,tool.availableFrom??0), duration);
      trial.book(resources, cursor, cursor + duration, `trial:${arm.id}`);
      cursor += duration;
      location = dock;
    }
    trialRoute(location, candidate.source);
    const resources = [`dock:${candidate.source}`, `sweep:${candidate.source}`];
    const firstActionTick = trial.earliest(resources, cursor, actionTotalTicks(candidate.source, 'pick'));
    return { arm, tick: firstActionTick, changes: arm.tool?.kind === need ? 0 : 1 };
  }
  function scheduleTask(arm, candidate, now) {
    const { piece, source, dest, final, buffered, via } = candidate;
    const task = { id: `MOVE-${String(nextTask++).padStart(3, '0')}`, arm: arm.id, piece: piece.id,
      source, dest, final, stage: piece.stage, neededTool: toolKind(piece.stage, config), accepted: now, buffered };
    piece.reserved = true;
    arm.busy = true;
    // 最終目的地在出發時就預約，中途停在交接台也不放掉：交接台上的工件一定有地方去
    if (!piece.claim) {
      if (isMachine(final, config)) machines[final].reserved = true;
      else stockReserved[final]++;
      piece.claim = { dest: final, buffered };
    }
    if (via) handoffs[via].reserved = piece.id;
    addEvent(now, 'accepted', { taskId: task.id, arm: arm.id, piece: piece.id, source, dest });
    let cursor = scheduleTool(arm, task, task.neededTool, now);
    cursor = scheduleRoute(arm, task, arm.location, source, cursor);
    const pick = scheduleActions(source, 'pick', arm, task, cursor);
    task.firstAction = pick.start;
    cursor = pick.end;
    addEvent(cursor, 'picked', { taskId: task.id, arm: arm.id, piece: piece.id, source });
    cursor = scheduleRoute(arm, task, source, dest, cursor);
    cursor = scheduleActions(dest, 'place', arm, task, cursor).end;
    task.finished = cursor;
    tasks.push(task);
    const firstSpan = spans.filter(s => s.taskId === task.id && s.category !== 'wait').reduce((min, s) => Math.min(min, s.start), Infinity);
    addEvent(firstSpan, 'execution_started', { taskId: task.id, arm: arm.id, piece: piece.id });
    addAgenda(cursor, 'task_finish', { task, arm, piece });
    // Clear shared storage docks before another carriage can be booked there.
    // The return route is reserved with the transfer, before later tasks plan
    // an arrival at the same WIP or FG dock.
    if (dest==='FG' || dest==='WIP') {
      const park=config.armStart[arm.id];
      const parked=scheduleRoute(arm,task,dest,park,cursor);
      addAgenda(parked,'park_finish',{arm,park});
    }
    return task;
  }
  // 行事曆裡沒有未來事件、也派不出任務時，每件沒完成的工件在等什麼
  function waitingFor(piece) {
    if (isMachine(piece.location, config) && machines[piece.location].status === 'processing') return `${piece.location} 加工完成`;
    const target = finalFor(piece);
    if (!target) {
      const step = config.recipe.route[piece.stage];
      if (!step) return 'FG 料倉空位';
      const busy = step.machines.map(id => `${id}（${machines[id].piece?.id ?? '已預約'}）`);
      return busy.length ? busy.join('、') : `${step.title} 機台`;
    }
    const step = leg(piece, target.final);
    if (step.blocked) return `${step.blocked.handoff}（交接台，${step.blocked.by} 占用）`;
    if (!step.source) return `通往 ${target.final} 的交接台`;
    const network = step.network, armsHere = Object.values(arms).filter(a => armNet(a.id) === network);
    if (!armsHere.length) return `${network} 的手臂`;
    return `${gripName[toolKind(piece.stage, config)]}（${network}）`;
  }
  function dispatch(now) {
    for (let n = 0; n < Object.keys(arms).length; n++) {
      const idle = Object.values(arms).filter(a => !a.busy);
      const list = candidates();
      if (!idle.length || !list.length) break;
      let chosen = null;
      for (const candidate of list) {
        const estimates = idle.filter(a => armNet(a.id) === candidate.network).map(a => armEstimate(a, candidate))
          .sort((x, y) => x.tick - y.tick || x.changes - y.changes || x.arm.id.localeCompare(y.arm.id));
        if (estimates.length && Number.isFinite(estimates[0].tick)) { chosen = { candidate, arm: estimates[0].arm }; break; }
      }
      if (!chosen) break;
      scheduleTask(chosen.arm, chosen.candidate, now);
      dispatches++;
    }
  }
  dispatch(0);
  let iterations = 0;
  while (agenda.length) {
    if (++iterations > 10000) throw new Error('Simulation exceeded event limit');
    const next = agenda.shift();
    clock = next.tick;
    if (next.type === 'process_finish') {
      const { machine, piece, step } = next;
      if (machine.piece !== piece || machine.status !== 'processing') throw new Error('Stale process event');
      machine.status = 'ready';
      piece.stage++;
      addEvent(clock, 'process_completed', { piece: piece.id, machine: machine.id, step: step.id, stage: piece.stage });
      if (isolateAt(piece, clock)) isolate(piece, machine, 'end');
    } else if (next.type==='park_finish') {
      next.arm.location=next.park; next.arm.busy=false;
    } else if (next.type === 'task_finish') {
      const { task, arm, piece } = next;
      if (piece.location !== holderOf(task.source, config) || !piece.reserved) throw new Error('Stale transfer event');
      const from = handoffs[holderOf(task.source, config)], to = handoffs[holderOf(task.dest, config)];
      if (isMachine(task.source, config)) {
        const machine = machines[task.source];
        if (machine.piece !== piece || machine.status !== 'ready') throw new Error('Source machine not ready');
        machine.piece = null; machine.status = 'idle';
      } else if (from) {
        if (from.piece !== piece) throw new Error('Stale handoff pickup');
        from.piece = null;
      } else stock[task.source]--;
      if (task.dest === task.final) piece.claim = null;
      if (to) {
        if (to.piece || to.reserved !== piece.id) throw new Error(`${to.id} 超過容量`);
        to.piece = piece; to.reserved = null;
      } else if (isMachine(task.dest, config) && isolateAt(piece, clock)) {
        isolate(piece, machines[task.dest], 'start');
      } else if (isMachine(task.dest, config)) {
        const machine = machines[task.dest];
        if (machine.piece || !machine.reserved) throw new Error('Destination machine unavailable');
        machine.reserved = false; machine.piece = piece; machine.status = 'processing';
        const step = config.recipe.route[piece.stage];
        let cursor = clock;
        for (let i = 0; i < step.seconds.length; i++) {
          const end = cursor + secondsToTicks(step.seconds[i], config);
          addSpan({ start: cursor, end, category: 'process', label: `${machine.id} · ${step.labels[i]}`,
            station: machine.id, piece: piece.id, step: step.id, resources: [`machine:${machine.id}`] });
          cursor = end;
        }
        addAgenda(cursor, 'process_finish', { machine, piece, step });
        addEvent(clock, 'process_started', { piece: piece.id, machine: machine.id, step: step.id });
      } else {
        stockReserved[task.dest]--;
        stock[task.dest]++;
        if (task.dest === 'FG') piece.done = true;
      }
      if (!piece.isolated) piece.location = holderOf(task.dest, config);
      piece.reserved = false;
      arm.busy = task.dest==='FG' || task.dest==='WIP'; arm.location = task.dest;
      addEvent(clock, 'placed', { taskId: task.id, arm: arm.id, piece: piece.id, dest: task.dest, done: piece.done });
      addEvent(clock, 'task_completed', { taskId: task.id, arm: arm.id, piece: piece.id });
    }
    dispatch(clock);
  }
  const open = pieces.filter(p => !p.done && !p.isolated);
  const deadlock = open.length ? { tick: clock, pieces: open.map(p => ({
    piece: p.id, at: p.location, waitingFor: waitingFor(p) })) } : null;
  // 同一 tick 隔離排最後：放進機台或加工完成之後才取出（沒有隔離時順序跟以前一樣）
  const last = e => e.type === 'isolated' ? 1 : 0;
  events.sort((a, b) => a.tick - b.tick || last(a) - last(b) || a.type.localeCompare(b.type));
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const completions = events.filter(e => e.type === 'process_completed');
  const parkYaw=Object.fromEntries(Object.entries(config.armStart).map(([id,park])=>{
    if(config.armPlacements?.[id])return [id,config.armPlacements[id].yaw];
    const path=layout.docks.find(d=>d.id===park).path, a=path.at(-2),b=path.at(-1);
    return [id,-Math.atan2(b[1]-a[1],b[0]-a[0])];
  }));
  const completedTick=events.filter(e=>e.type==='placed' && e.done).at(-1)?.tick ?? lastTick;
  const completedAtMinutes=ticksToSeconds(completedTick,config)/60;
  const result = { config, options, parkYaw, pieces, machines, arms, tools, stock, tasks, spans, events, deadlock, isolated,
    reservations: Object.fromEntries(calendar.intervals), durationTicks: lastTick,
    stats: { piecesDone: pieces.filter(p => p.done).length, piecesIsolated: isolated.length, processCompletions: completions.length,
      netProcessMinutes: completions.reduce((sum, e) => sum + config.recipe.route.find(s => s.id === e.step).seconds.reduce((a, b) => a + b, 0) / 60, 0),
      dispatches, waits: spans.filter(s => s.category === 'wait').length,
      completedTick,completedAtMinutes,
      lateByMinutes: options.dueMinutes == null ? null : Math.max(0, completedAtMinutes - options.dueMinutes) } };
  return result;
}

export function deadlockText(deadlock) {
  return '死鎖：' + deadlock.pieces.map(p => `${p.piece} 在 ${p.at} 等 ${p.waitingFor}`).join('；');
}

// 依事件重播每件工件的持有者（料倉、機台、交接台或手臂）：取件要從目前的持有者手上取，
// 手臂一次只拿一件，交接台不超過容量
function holderErrors({ config, events, options }) {
  const errors = [], quantity = options.quantity ?? config.recipe.quantity;
  const holder = Object.fromEntries(Array.from({ length: quantity }, (_, i) => [`P${String(i + 1).padStart(2, '0')}`, 'RAW']));
  const count = h => Object.values(holder).filter(x => x === h).length;
  const capacity = Object.fromEntries((config.handoffs ?? []).map(h => [h.id, h.capacity]));
  for (const e of events) {
    if (e.type === 'picked') {
      const from = holderOf(e.source, config);
      if (holder[e.piece] !== from) errors.push(`${e.piece} 在 ${holder[e.piece]}，${e.arm} 卻從 ${from} 取走`);
      if (count(e.arm)) errors.push(`${e.arm} 同時持有兩件工件`);
      holder[e.piece] = e.arm;
    } else if (e.type === 'placed') {
      const to = holderOf(e.dest, config);
      if (holder[e.piece] !== e.arm) errors.push(`${e.piece} 不在 ${e.arm} 手上，卻由它放到 ${to}`);
      holder[e.piece] = to;
      if (Object.hasOwn(capacity, to) && count(to) > capacity[to]) errors.push(`${to} 超過容量 ${capacity[to]}`);
      if (config.stations[to] && count(to) > 1) errors.push(`${to} 同時放了兩件工件`);
    } else if (e.type === 'isolated') {
      if (holder[e.piece] !== e.machine) errors.push(`${e.piece} 不在 ${e.machine}，卻從那裡隔離`);
      holder[e.piece] = 'ISOLATED';
    }
  }
  return errors;
}

export function validateSimulation(result) {
  if (result.deadlock) return [deadlockText(result.deadlock)];
  const errors = holderErrors(result);
  const { config, pieces, stock, events, tasks, reservations } = result;
  const quantity = result.options.quantity ?? config.recipe.quantity;
  if (pieces.length !== quantity) errors.push('Unexpected quantity');
  // 隔離件（P3-6）不入庫：停在 ISOLATED，做過的工序是配方的前段；其餘工件照常完工
  const kept = pieces.filter(p => !p.isolated), route = config.recipe.route.map(step => step.id);
  if (kept.some(p => !p.done || p.stage !== route.length || p.location !== 'FG')) errors.push('Unfinished workpieces');
  if (pieces.some(p => p.isolated && (p.done || p.location !== 'ISOLATED'))) errors.push('Isolated workpiece left the line');
  if (stock.RAW !== 0 || stock.WIP !== 0 || stock.FG !== kept.length) errors.push('Incorrect final stock');
  let completions = 0;
  for (const piece of pieces) {
    const sequence = events.filter(e => e.type === 'process_completed' && e.piece === piece.id).map(e => e.step);
    completions += sequence.length;
    const expected = piece.isolated ? route.slice(0, sequence.length) : route;
    if (sequence.join(',') !== expected.join(',')) errors.push(`${piece.id}: invalid route`);
  }
  if (completions !== kept.length * route.length + pieces.filter(p => p.isolated).reduce((n, p) => n + p.stage, 0)) errors.push('Incorrect process completion count');
  if (events.filter(e => e.type === 'placed' && e.dest === 'FG').length !== kept.length) errors.push('Incorrect FG confirmation count');
  for (const [resource, rows] of Object.entries(reservations)) {
    for (let i = 1; i < rows.length; i++) if (rows[i].start < rows[i - 1].end) errors.push(`Overlap on ${resource}`);
  }
  for (const id of Object.keys(config.stations)) {
    const rows = result.spans.filter(s => s.category === 'process' && s.station === id).sort((a, b) => a.start - b.start);
    for (let i = 1; i < rows.length; i++) if (rows[i].start < rows[i - 1].end) errors.push(`Overlapping process on ${id}`);
  }
  const occupancy = { RAW: quantity, WIP: 0, FG: 0 };
  for (const event of events) {
    if (event.type === 'picked' && Object.hasOwn(occupancy, event.source)) occupancy[event.source]--;
    if (event.type === 'placed' && Object.hasOwn(occupancy, event.dest)) occupancy[event.dest]++;
    for (const key of Object.keys(occupancy)) if (occupancy[key] < 0 || occupancy[key] > config.stockCapacity[key]) errors.push(`${key} capacity violated at ${event.tick}`);
  }
  if (new Set(result.tools.map(t => t.id)).size !== result.tools.length || new Set(result.tools.map(t => t.slot)).size !== result.tools.length) errors.push('Tool or slot IDs are not unique');
  for (const task of tasks) if (task.neededTool !== toolKind(task.stage, config)) errors.push(`${task.id}: wrong gripper`);
  return errors;
}
