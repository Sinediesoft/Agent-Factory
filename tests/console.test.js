import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolvePage} from '../src/console/navigation.js';
import {sceneSummary} from '../src/console/overview.js';
import {completedOperations, sceneOperations} from '../src/console/progress.js';
import {restorePlan, runLayout} from '../src/plan-state.js';
import {stateAt} from '../src/playback.js';

const html = readFileSync(new URL('../index.html',import.meta.url),'utf8');
test('五個工作頁共用一個控制台，保留舊網址及跨頁入口',()=>{
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(ids.length,new Set(ids).size);
  for (const id of ['scene','order-select','draft-actions','stop-panel','production-bar','showcase-bar',
    'seek','wire-tools','gantt','hermes-panel','option-panel','recognition-stats','piece-panel','mes-link']) {
    assert.ok(ids.includes(id),id);
  }
  for(const [,hash] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(hash),hash);
  assert.equal(resolvePage('').view,'A');
  for(const [letter,id] of Object.entries({A:'command',B:'mission',C:'blueprint',D:'vision',E:'wall'})) {
    assert.equal(resolvePage('#'+letter).id,id);
    assert.equal(resolvePage('#'+id).view,letter);
    assert.ok(html.includes('data-view="'+letter+'" href="#'+id+'"'));
  }
  assert.equal(resolvePage('#telemetry','A').anchor,'telemetry');
  assert.equal(resolvePage('#piece-panel','D').view,'D');
  assert.equal(resolvePage('#hermes-panel','B').view,'B');
});

const {draft} = restorePlan(null,{newId:()=> 'test'});
test('中控交期與工序分母跟著 3D 的訂單，排不出時不顯示舊工時',()=>{
  const {config,run}=runLayout(draft.layout,'SO-001',draft.resources);
  assert.deepEqual(sceneSummary(config,run),{finish:'257.4',due:'交期 240 分',late:true,margin:'晚交 17.4 分',quantity:6,steps:42});
  const other=runLayout(draft.layout,'SO-003',draft.resources);
  const summary=sceneSummary(other.config,other.run);
  assert.equal(summary.steps,24);
  assert.equal(summary.quantity,4);
  const invalid=sceneSummary(other.config,{stats:null});
  assert.equal(invalid.margin,'—');
  assert.equal(invalid.finish,'—');
});

test('A 與 E 的工序計數保留 MES 出站關卡，倒轉回放時也要重算',()=>{
  const {run}=runLayout(draft.layout,'SO-001',draft.resources);
  const first=sceneOperations(run).toSorted((a,b)=>a.end-b.end)[0];
  const gates={[first.station]:'awaiting_track_out'};
  assert.equal(completedOperations(run,stateAt(run,first.end,gates)),0);
  assert.equal(completedOperations(run,stateAt(run,first.end)),1);
  assert.equal(completedOperations(run,stateAt(run,run.durationTicks)),42);
  assert.equal(completedOperations(run,stateAt(run,0)),0);
});
