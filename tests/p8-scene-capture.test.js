// P8-2B：辨識截圖從 app.js 抽到 scene/capture.js。先備妥標記再拍；使用者切到監視或試播也拍一般場景的指定 tick；
// 成功或擲錯都在 finally 還原那件的外觀與使用者的畫面，還原之後才編 PNG。場景與辨識相機用替身，記下每一步的先後。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSceneCapture } from '../src/scene/capture.js';
import { PLAIN_VIEW } from '../src/scene/scene-data.js';
import { markOf } from '../src/workpiece-marking.js';

const run = { id: 'prod-1', recipeCode: 'PM6', date: '20261223', scenario: { name: 'baseline', seed: 1, inject: [] } };
const operation = { id: 'P03-WIRE-03', piece: 'P03', step: 'WIRE', station: 'WIRE-01' };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

// 替身場景：一件工件、使用者正在機內監視 CNC-L01、目前 tick 100。log 記下每一步與當下那件的外觀
function stage({ texture = { id: 'texture' }, shoot = () => ({ pixels: 'px' }), showing = run } = {}) {
  const log = [], before = { id: 'old-map' }, top = { map: before, needsUpdate: false };
  const mesh = { visible: false, material: [{}, {}, top, {}, {}, {}] };
  const look = () => `visible=${mesh.visible} map=${top.map?.id}`;
  const pending = deferred();
  const scene = {
    marks: {
      hold(mark) { log.push(`hold ${mark.key}`); return pending.promise; },
      release(mark) { log.push(`release ${mark.key}`); },
    },
    workpiece: id => { assert.equal(id, 'P03'); return mesh; },
    cutaway(view, state) { log.push(`cutaway ${view.kind} t=${state.tick}`); },
    update(state, { view, batch }) { log.push(`update ${view.kind} t=${state.tick} batch=${batch?.run.id}`); },
    rig: {
      bind(stations) { log.push(`bind ${Object.keys(stations)}`); return { ok: true }; },
      shoot(station) { log.push(`shoot ${station} ${look()}`); return shoot(); },
      async encode(shot) { log.push(`encode ${shot.pixels} ${look()}`); return { png: 'png', timing: {} }; },
    },
  };
  const ready = deferred();
  const capture = createSceneCapture({ scene, ready: ready.promise, showing: () => showing && { run: showing },
    stateAt: (tick = 100) => ({ tick }), restore: () => log.push(`restore interior ${look()}`) });
  return { capture, log, mesh, top, before, texture, release: () => pending.resolve(texture), ready };
}
const markKey = markOf({ recipeCode: run.recipeCode, date: run.date, piece: 'P03' }).key;

test('a shot waits for the mark texture, renders the plain scene at the gate tick, restores the piece and the user’s view, then encodes', async () => {
  const s = stage();
  const out = s.capture.shoot({ run, operation, attempt: 1, tick: 4200, replaced: false });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(s.log, [`hold ${markKey}`], '貼圖還沒畫好就不拍');
  s.release();
  assert.deepEqual(await out, { png: 'png', timing: {} });
  assert.deepEqual(s.log, [
    `hold ${markKey}`,
    'cutaway plain t=4200', 'update plain t=4200 batch=prod-1', // 使用者在機內監視，截圖仍是一般場景的關卡 tick
    'shoot WIRE-01 visible=true map=texture',
    'restore interior visible=false map=old-map', // 那件先還原，再回到使用者的畫面
    `release ${markKey}`,
    'encode px visible=false map=old-map', // 還原之後才編 PNG
  ]);
  assert.equal(s.top.needsUpdate, false, '原本就有貼圖，還原時不用重編著色器');
});

test('a failing render still restores the piece and the user’s view, releases the mark and never encodes', async () => {
  const s = stage({ shoot: () => { throw new Error('WebGL 錯誤 1282'); } });
  s.release();
  await assert.rejects(s.capture.shoot({ run, operation, attempt: 1, tick: 4200 }), /WebGL 錯誤 1282/);
  assert.deepEqual(s.log.slice(1), ['cutaway plain t=4200', 'update plain t=4200 batch=prod-1', 'shoot WIRE-01 visible=true map=texture',
    'restore interior visible=false map=old-map', `release ${markKey}`]);
  assert.equal(s.mesh.visible, false);
  assert.equal(s.top.map, s.before);
});

test('no shot when the mark cannot be drawn or the 3D shows another batch; the mark is released either way', async () => {
  const blank = stage({ texture: null });
  blank.release();
  await assert.rejects(blank.capture.shoot({ run, operation, attempt: 1, tick: 4200 }), /工件標記貼圖產生失敗/);
  assert.deepEqual(blank.log, [`hold ${markKey}`, `release ${markKey}`]);
  for (const showing of [null, { ...run, id: 'prod-2' }]) {
    const other = stage({ showing });
    other.release();
    await assert.rejects(other.capture.shoot({ run, operation, attempt: 1, tick: 4200 }), /3D 沒有在播批次 prod-1/);
    assert.deepEqual(other.log, [`hold ${markKey}`, `release ${markKey}`]);
  }
});

test('binding the cameras waits for the models and test-shoots the plain scene at the current tick, then restores the user’s view', async () => {
  const s = stage();
  const out = s.capture.bind({ 'CNC-L01': {}, 'WIRE-01': {} });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(s.log, [], '模型還沒裝好');
  s.ready.resolve();
  assert.deepEqual(await out, { ok: true });
  assert.deepEqual(s.log, ['cutaway plain t=100', 'update plain t=100 batch=prod-1', 'bind CNC-L01,WIRE-01', 'restore interior visible=false map=old-map']);
  assert.equal(PLAIN_VIEW.kind, 'plain');
});
