import assert from 'node:assert/strict';
import test from 'node:test';
import { commitModule, placementTargets, restoreFactoryLayout } from '../src/factory-layout.js';
import { createToolRunner, draftContext, restoreDraft, reviseDraft } from '../src/hermes-tools.js';

import { MemoryStorage } from './memory-storage.js';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const draft = { id: 'draft-1', revision: 3 };
const context = draftContext(draft);
const call = (over = {}) => ({ run_id: 'run-1', id: 'call-1', name: 'get_layout', arguments: {}, context,
  expires_at: new Date(NOW + 60_000).toISOString(), ...over });
const env = (over = {}) => ({ runId: 'run-1', context, now: NOW, ...over });

function setup(reply = () => ({ status: 'accepted' })) {
  const sent = [], layout = restoreFactoryLayout();
  let reads = 0;
  const scene = { layout: () => { reads += 1; return layout; } };
  const runner = createToolRunner({ storage: new MemoryStorage(),
    send: async (runId, callId, body) => { sent.push({ runId, callId, body }); return reply(sent.length); } });
  return { runner, scene, sent, reads: () => reads };
}

test('get_layout reports the modules on the floor and echoes the call context', async () => {
  const { runner, scene, sent } = setup();
  await runner.handle(call(), env(), scene).sent;
  const [{ body }] = sent;
  assert.equal(body.ok, true);
  assert.deepEqual(body.context, context);
  assert.equal(body.result_revision, 3);
  assert.equal(body.data.modules.length, 46);
  assert.deepEqual(body.data.emptyDocks.map(d => d.code), ['B']);
  assert.deepEqual(body.data.issues, []);
  assert.match(body.text, /^場上 46 個模組：機台 8、手臂 2、軌道 36。/);
  assert.equal(runner.record('run-1', 'call-1').state, 'delivered');
});

test('the same runId:callId runs once and a replay sends the stored result again', async () => {
  let up = false;
  const { runner, scene, sent, reads } = setup(() => (up ? { status: 'accepted' } : Promise.reject(new Error('offline'))));
  await runner.handle(call(), env(), scene).sent; // 網路斷了，結果留在 pending
  assert.equal(runner.record('run-1', 'call-1').state, 'pending');
  up = true;
  await runner.handle(call(), env(), scene).sent; // SSE 重播同一個呼叫
  assert.equal(reads(), 1);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, sent[0].body);
  assert.equal(runner.record('run-1', 'call-1').state, 'delivered');
  await runner.handle(call(), env(), scene).sent; // 收據到了之後再重播：不再送
  assert.equal(sent.length, 2);
});

test('replays while the first send is in flight share one request', async () => {
  const answers = [];
  const { runner, scene, sent, reads } = setup(() => new Promise(resolve => answers.push(resolve)));
  const first = runner.handle(call(), env(), scene).sent, second = runner.handle(call(), env(), scene).sent;
  for (const answer of answers) answer({ status: 'accepted' });
  await Promise.all([first, second]);
  assert.equal(reads(), 1);
  assert.equal(sent.length, 1);
});

test('resend after a reload delivers results still waiting for a receipt', async () => {
  const storage = new MemoryStorage(), sent = [];
  let up = false;
  const send = async (runId, callId, body) => {
    if (!up) throw new Error('offline');
    sent.push({ runId, callId, body }); return { status: 'accepted' };
  };
  const layout = restoreFactoryLayout();
  await createToolRunner({ storage, send }).handle(call(), env(), { layout: () => layout }).sent;
  up = true;
  const reloaded = createToolRunner({ storage, send });
  await reloaded.resend('run-1');
  assert.deepEqual(sent.map(s => s.callId), ['call-1']);
  assert.equal(reloaded.record('run-1', 'call-1').state, 'delivered');
  reloaded.forget('run-1');
  assert.equal(storage.length, 0);
});

test('an unknown tool answers with an error instead of throwing', async () => {
  const { runner, scene, sent } = setup();
  await runner.handle(call({ name: 'clear_layout' }), env(), scene).sent;
  assert.equal(sent[0].body.ok, false);
  assert.match(sent[0].body.text, /沒有 clear_layout 這個工具/);
});

test('expired, stopped and stale calls do not run and send nothing', async () => {
  const { runner, scene, sent, reads } = setup();
  assert.equal(runner.handle(call({ expires_at: new Date(NOW).toISOString() }), env(), scene).skipped, 'expired');
  assert.equal(runner.handle(call(), env({ stopped: true }), scene).skipped, 'stopped');
  assert.equal(runner.handle(call({ run_id: 'run-0' }), env(), scene).skipped, 'stale');
  assert.equal(reads(), 0);
  assert.equal(sent.length, 0);
});

test('a layout changed after the run started is refused with a reason, not read', async () => {
  const { runner, scene, sent, reads } = setup();
  await runner.handle(call(), env({ context: draftContext({ id: 'draft-1', revision: 4 }) }), scene).sent;
  assert.equal(reads(), 0);
  assert.equal(sent[0].body.ok, false);
  assert.deepEqual(sent[0].body.context, context); // 回原本的上下文，ToolRelay 才收得下這個錯誤
  assert.equal(sent[0].body.result_revision, 3);
  assert.match(sent[0].body.text, /3 → 4.*重新規劃/);
});

test('a rejected result is kept as rejected and not sent again', async () => {
  const { runner, scene, sent } = setup(() => ({ status: 'expired', error: '這個呼叫已經逾時或執行已經結束' }));
  await runner.handle(call(), env(), scene).sent;
  await runner.resend('run-1');
  assert.equal(sent.length, 1);
  assert.equal(runner.record('run-1', 'call-1').reason, '這個呼叫已經逾時或執行已經結束');
});

test('the draft keeps its id across reloads of the same layout and gets a new one otherwise', () => {
  const layout = restoreFactoryLayout(), ids = ['a', 'b'];
  const first = restoreDraft(null, layout, () => ids.shift());
  assert.deepEqual([first.id, first.revision], ['a', 0]);
  assert.equal(restoreDraft(first, restoreFactoryLayout()), first);
  const row = layout.modules.find(r => r.id === 'WIRE-01');
  const moved = commitModule(layout, row, placementTargets(layout, row, 0).find(t => t.id === 'B').pose);
  const revised = reviseDraft(first, moved);
  assert.deepEqual([revised.id, revised.revision], ['a', 1]);
  assert.equal(restoreDraft(revised, moved), revised);
  assert.equal(restoreDraft(revised, restoreFactoryLayout(JSON.stringify(moved))), revised); // 重新整理後還原的同一個布局
  assert.deepEqual(restoreDraft(revised, layout, () => ids.shift()).id, 'b'); // 存的布局不見了，舊草稿不能沿用
});

test('a result above 64 KB is replaced by a small explicit error instead of a cut-down layout', async () => {
  const base = restoreFactoryLayout(), sent = [];
  const huge = { ...base, modules: [...Array(8)].flatMap((_, i) => base.modules.map(m => ({ ...m, id: `${m.id}-${i}` }))) };
  const runner = createToolRunner({ storage: new MemoryStorage(), send: async (runId, callId, body) => { sent.push(body); return { status: 'accepted' }; } });
  await runner.handle(call(), env(), { layout: () => huge }).sent;
  assert.equal(sent[0].ok, false);
  assert.deepEqual(sent[0].data, {});
  assert.match(sent[0].text, /超過 64 KB/);
  assert.ok(JSON.stringify(sent[0]).length < 1024);
});
