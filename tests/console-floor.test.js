import test from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from '../src/agent-tools.js';
import { floorDrawing, shopTotals, unitRow } from '../src/console/floor.js';
import { equipment } from '../src/evidence.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { stateAt } from '../src/playback.js';
import { operationsOf } from '../src/production-run.js';
import { southCell, southResources } from './rail-cells.js';

const { draft } = restorePlan(null, { newId: () => 'test' });

test('工程藍圖依場地、路網與實際模組配置繪製', () => {
  const resources = southResources();
  resources.floor = { width: 80, depth: 90 };
  const { config } = runLayout(southCell(), draft.orderId, resources);
  const svg = floorDrawing(config, resources.floor);
  assert.match(svg, /width="80" height="90"/);
  assert.match(svg, /translate\(23.7 -11.5\)" data-af-pick="WIRE-01"/);
  assert.match(svg, /XFER-01 · 交接台/);
  assert.match(svg, /RACK-01 · 換爪架/);
  assert.match(svg, /data-af-arm="R3"/);
  assert.equal(svg.match(/data-af-pick=/g).length, Object.keys(config.stations).length);
  assert.doesNotMatch(svg, /undefined|NaN/);
});

test('設備清冊列出每台的路網與停靠位，交接台列兩面，斷軌的列在自己的路網', () => {
  const rows = layout => new Map(equipment(layout).map(unitRow).map(r => [r.id, `${r.network} / ${r.dock}`]));
  const south = rows(southCell());
  assert.equal(south.get('CNC-R02'), 'NET-1 / CNC-R02');
  assert.equal(south.get('WIRE-01'), 'NET-2 / SPUR-03');
  assert.equal(south.get('XFER-01'), 'NET-1 ⇄ NET-2 / A ⇄ SPUR-01');
  const cut = rows({ ...draft.layout, modules: draft.layout.modules.filter(m => m.id !== 'MAIN-CNC') });
  assert.notEqual(cut.get('CNC-L01').split(' / ')[0], cut.get('R1').split(' / ')[0]);
});

test('清空草稿後不顯示舊機台、工序或完工時間', () => {
  const { change } = runTool('clear_layout', draft, {});
  const { config, run: sim } = runLayout(change.layout, draft.orderId, draft.resources);
  assert.doesNotMatch(floorDrawing(config), /data-af-pick|data-af-arm/);
  const totals = shopTotals({ config, sim, state: stateAt(sim, 0) });
  assert.equal(totals.busy, '0 / 0');
  assert.equal(totals.slack, '尚無排程');
  assert.equal(totals.steps, '—');
});

test('現場看板依目前回放與進出站關卡計數，切單後工序數與成品數依工單更新', () => {
  const { config, run: sim } = runLayout(draft.layout, 'SO-003', draft.resources);
  const [{ station, start, end }] = operationsOf(sim);
  const at = (tick, gate) => shopTotals({ config, sim, state: stateAt(sim, tick, gate && { [station]: gate }) });
  assert.equal(at(start, 'awaiting_recognition').busy, '0 / 8');
  assert.equal(at(start, 'awaiting_track_in').busy, '0 / 8');
  assert.equal(at(start).busy, '1 / 8');
  assert.equal(at(end, 'awaiting_track_out').steps, '0 / 24');
  assert.equal(at(end).steps, '1 / 24');
  assert.equal(at(sim.durationTicks).done, '4 / 4');
  assert.equal(at(sim.durationTicks).steps, '24 / 24');
  assert.equal(at(0).done, '0 / 4');
});
