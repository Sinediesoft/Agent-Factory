// 伺服器推進（P7-3，計畫 D5）：沒有任何分頁也做完整批、取像失聯停在關卡、服務重啟、指令與跟隨畫面。
// 相機是假的，讀值照情境算；真的取像程序由 tools/p7-private-rehearsal.mjs 跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { createRunner } from '../server/runner.js';
import { nextAction } from '../src/production-run.js';
import { scenarioReader } from '../src/production-driver.js';
import { createRemoteProduction } from '../src/remote-production.js';
import { input } from './production-harness.js';

const quiet = { info() {}, warn() {}, error() {} };
const SPEED = 200; // 測試的時鐘比實際快幾倍
const started = Date.now(), now = () => started + (Date.now() - started) * SPEED;
const until = async (what, ok, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await ok()) return; await new Promise(r => setTimeout(r, 2)); }
  throw new Error(`等不到：${what}`);
};

function setup(t, { capture: cameraOn = true, mes = new MockMes() } = {}) {
  const ledger = new ProductionLedger({ mes, now }), runners = [];
  const camera = { state: cameraOn ? 'ready' : 'down', shots: [], opened: [], fail: null, gate: null };
  const capture = {
    status: () => ({ state: camera.state, error: camera.state === 'ready' ? null : '取像瀏覽器斷線' }),
    open: async view => { camera.opened.push(view.run.id); },
    async shoot({ view, operationId, attempt }) {
      if (camera.state !== 'ready') throw new Error('取像程序沒有就緒');
      if (camera.fail) throw new Error(camera.fail);
      await camera.gate;
      camera.shots.push(`${operationId}#${attempt}`);
      return { png: view.run.id, timing: { render: 1 } };
    },
  };
  const vision = Promise.resolve({ async read({ runId, operationId, attempt }) {
    const { run, state } = ledger.getRun(runId), operation = run.revisions.at(-1).operations.find(o => o.id === operationId);
    const reading = scenarioReader({ run, operation, attempt, replaced: state.operations[operationId].replaced });
    return { ok: true, reading: { ...reading, capture: { id: `${runId}:${operationId}:recognition:${attempt}` } } };
  } });
  const boot = () => {
    const runner = createRunner({ ledger, capture, vision, log: quiet, now, tickMs: 1 });
    runner.driver.setRate(1800);
    runners.push(runner);
    return runner;
  };
  t.after(async () => { await Promise.all(runners.map(r => r.stop())); ledger.close(); mes.close(); });
  return { ledger, camera, capture, boot };
}
async function begin(env, runner, orderId = 'SO-002', scenario) {
  const { ok, run, message } = await runner.create(input(orderId, scenario));
  assert.equal(ok, true, message);
  await until('就緒', () => runner.driver.producible());
  assert.deepEqual(await runner.command('start', { run_id: run.id }), { ok: true });
  return run.id;
}
const done = (env, id) => () => ['completed', 'terminated', 'stopped'].includes(env.ledger.getRun(id).state.status);

test('the server finishes a batch with no tab open: every gate once, each reading from its own shot', async t => {
  const env = setup(t), runner = env.boot(), id = await begin(env, runner);
  await until('完成', done(env, id));
  const { state, transactions } = env.ledger.getRun(id);
  assert.equal(state.status, 'completed');
  assert.deepEqual([state.counts.trackIn, state.counts.trackOut, state.counts.recognition.match, env.camera.shots.length], [18, 18, 18, 18]);
  assert.equal(transactions.length, 37);
  assert.deepEqual(env.camera.opened, [id]);
});

test('a lost camera holds the gate without recording a reading, then stops the line once; resuming needs the camera back', async t => {
  const env = setup(t), runner = env.boot(), id = await begin(env, runner);
  await until('先做幾道', () => env.ledger.getRun(id).state.counts.trackOut >= 3);
  env.camera.state = 'down';
  await until('停在關卡', () => runner.live().wait?.text.includes('等取像程序'));
  const held = env.ledger.getRun(id).state, gate = nextAction(env.ledger.getRun(id).run, held);
  assert.deepEqual([held.status, runner.driver.clock.tick], ['running', gate.tick]);
  assert.equal(runner.live().cameras.ready, false);
  await until('停線', done(env, id));
  const { state, events } = env.ledger.getRun(id);
  assert.deepEqual([state.status, state.interlock.reason, state.tick], ['stopped', 'capture_lost', gate.tick]);
  assert.equal(state.counts.recognition.unreadable, 0);
  assert.equal(events.filter(e => e.type === 'interlock.raised').length, 1);
  assert.equal((await runner.command('resume', { run_id: id, operator: 'A' })).code, 'capture_lost');
  env.camera.state = 'ready';
  await until('相機接回', () => runner.live().cameras?.ready);
  assert.deepEqual(await runner.command('resume', { run_id: id, operator: 'A' }), { ok: true });
  await until('完成', done(env, id));
  const end = env.ledger.getRun(id).state;
  assert.deepEqual([end.status, end.counts.trackIn, end.counts.recognition.match, end.counts.recognition.unreadable], ['completed', 18, 18, 0]);
});

test('a short camera drop continues by itself with no stop', async t => {
  const env = setup(t), runner = env.boot(), id = await begin(env, runner);
  await until('先做幾道', () => env.ledger.getRun(id).state.counts.trackOut >= 2);
  env.camera.fail = '取像逾時（10 秒）';
  await until('停在關卡', () => runner.live().wait?.text.includes('取像逾時'));
  env.camera.fail = null;
  await until('完成', done(env, id));
  const { state, events } = env.ledger.getRun(id);
  assert.deepEqual([state.status, events.some(e => e.type === 'interlock.raised')], ['completed', false]);
});

test('a restart mid-batch records one stop, never repeats a report, and waits for a person', async t => {
  const env = setup(t), first = env.boot(), id = await begin(env, first);
  await until('先做幾道', () => env.ledger.getRun(id).state.counts.trackIn >= 6);
  await first.stop();
  const before = env.ledger.getRun(id).state;
  assert.equal(before.status, 'running');
  for (let i = 0; i < 2; i++) { const again = env.boot(); await again.restored; await again.stop(); } // 重啟兩次也只有一次停線
  const runner = env.boot();
  await until('相機綁好', () => runner.live().cameras?.ready);
  const stopped = env.ledger.getRun(id).state;
  assert.deepEqual([stopped.status, stopped.interlock.reason, stopped.seq], ['stopped', 'service_restart', before.seq + 1]);
  await runner.command('resume', { run_id: id, operator: 'A' });
  await until('完成', done(env, id));
  const { state, transactions } = env.ledger.getRun(id);
  assert.deepEqual([state.status, state.counts.trackIn, state.counts.trackOut, transactions.length], ['completed', 18, 18, 37]);
});

test('a batch whose schedule was never confirmed is published after a restart', async t => {
  const env = setup(t), { run } = env.ledger.createRun(input('SO-002'));
  const runner = env.boot();
  await until('就緒', () => runner.driver.producible());
  assert.equal(env.ledger.getRun(run.id).state.published, 1);
});

test('one approval makes one batch, a live batch refuses another, and commands for an old batch are refused', async t => {
  const env = setup(t), runner = env.boot(), body = input('SO-001');
  const [a, b] = await Promise.all([runner.create(body), runner.create(body)]);
  assert.equal(a.run.id, b.run.id);
  assert.equal(env.ledger.listRuns().length, 1);
  await until('就緒', () => runner.driver.producible());
  await runner.command('start', { run_id: a.run.id });
  assert.equal((await runner.create(input('SO-002'))).code, 'batch_live');
  assert.equal((await runner.create(body)).run.id, a.run.id);
  assert.equal((await runner.command('terminate', { run_id: 'prod-old' })).code, 'stale_run');
  assert.equal((await runner.command('constructor', { run_id: a.run.id })).code, 'not_found');
  assert.equal((await runner.command('resume', { run_id: a.run.id, operator: 'A' })).code, 'not_stopped');
  assert.equal((await runner.command('rate', { rate: 1e9 })).code, 'bad_request');
  assert.deepEqual(await runner.command('terminate', { run_id: a.run.id, operator: 'A' }), { ok: true });
  assert.equal(env.ledger.getRun(a.run.id).state.status, 'terminated');
});

test('followers show the same batch, never pass an open gate, and only the controlling one can act', async t => {
  const env = setup(t), runner = env.boot(), stopAt = Promise.withResolvers();
  const copy = async value => structuredClone(await value);
  const tab = held => createRemoteProduction({ pollMs: 1e6, control: { held, observe() {} }, api: {
    live: () => copy({ ok: true, ...runner.live() }), get: id => copy({ ok: true, ...env.ledger.getRun(id) }), list: () => copy({ ok: true, runs: env.ledger.listRuns() }),
    create: body => copy(runner.create(body)), command: (action, body) => copy(runner.command(action, body)) } });
  const main = tab(true), other = tab(false);
  await main.restore(); await other.restore();
  const run = await main.create(input('SO-002'));
  await until('就緒', async () => { await main.poll(); return main.producible(); });
  await other.poll();
  assert.deepEqual([other.batch.run.id, other.producible()], [run.id, false]);
  await other.start();
  assert.equal(env.ledger.getRun(run.id).state.status, 'ready');
  env.camera.gate = stopAt.promise;
  await main.start();
  await other.poll();
  assert.equal(other.status(), 'running');
  const gate = nextAction(other.batch.run, other.batch.state).tick;
  for (let at = 0; at < 1e7; at += 1e5) assert.ok(other.advance(at) <= gate);
  stopAt.resolve();
  await until('完成', done(env, run.id));
  await main.poll(); await other.poll();
  for (const view of [main, other]) assert.deepEqual([view.status(), view.batch.state.counts.trackOut, view.history[0].status], ['completed', 18, 'completed']);
  other.seek(100);
  assert.deepEqual([other.clock.tick, main.clock.tick === 100], [100, false], '回看只動自己的時鐘');
});

test('a report booked between asking for the clock and reading the batch does not leave the follower behind it', async t => {
  const env = setup(t), runner = env.boot(), hold = Promise.withResolvers();
  const id = await begin(env, runner), early = structuredClone(runner.live());
  await until('進了幾站', () => env.ledger.getRun(id).state.counts.trackIn > 2);
  env.camera.gate = hold.promise;
  const view = createRemoteProduction({ pollMs: 1e6, control: { held: false, observe() {} }, api: {
    live: async () => ({ ok: true, ...early }), get: async run => structuredClone({ ok: true, ...env.ledger.getRun(run) }), list: async () => ({ ok: true, runs: [] }) } });
  await view.restore();
  assert.ok(view.batch.state.tick > early.tick);
  assert.equal(view.clock.tick, view.batch.state.tick);
  hold.resolve();
});

test('when the ledger cannot write, the runner pauses instead of spinning and carries on once it can', async t => {
  const env = setup(t), runner = env.boot(), id = await begin(env, runner), append = env.ledger.appendEvent;
  await until('先做幾道', () => env.ledger.getRun(id).state.counts.trackOut >= 2);
  let tries = 0;
  env.ledger.appendEvent = () => { tries++; throw new Error('database or disk is full'); };
  await until('寫入失敗', () => tries > 0);
  const from = tries;
  await new Promise(r => setTimeout(r, 40)); // 測試時鐘 8 秒：每 2 秒最多再試一次
  assert.ok(tries - from <= 5, `重試 ${tries - from} 次`);
  assert.match(runner.live().error, /disk is full/);
  env.ledger.appendEvent = append;
  await until('完成', done(env, id));
  assert.equal(env.ledger.getRun(id).state.status, 'completed');
});
