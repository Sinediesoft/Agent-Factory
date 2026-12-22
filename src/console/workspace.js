import { mountNavigation } from './navigation.js';
import { mountPlanning } from './planning.js';
import { mountFloor } from './floor.js';
import { mountQuality } from './quality.js';

const $ = id => document.getElementById(id);

// 延後建立比較與品管工具，避免單純看 3D 時就重算所有方案、載入驗收影像。
export function mountWorkspace({getDraft, onCompare, onInspect, onEdit, readScene, resize}) {
  let planning, floor, quality, page;
  function inspect(id) {
    navigation.go('#command');
    onInspect(id);
  }
  function render(state) {
    if (page === 'B') {
      if (planning) planning.sync();
      else planning = mountPlanning($('planning'), {getDraft, onCompare(comparison) {
        onCompare(comparison);
        navigation.go('#option-panel');
      }});
    } else if (page === 'C' || page === 'E') {
      floor ??= mountFloor({
        blueprint: $('blueprint'), wall: $('wall'), onInspect: inspect,
        onEdit() { navigation.go('#command'); onEdit(); },
      });
      floor.update(page, readScene(state));
    } else if (page === 'D') {
      quality ??= mountQuality($('quality'), {onInspect: inspect});
      quality.update(readScene(state));
    }
  }
  const navigation = mountNavigation(view => {
    page = view;
    if (view === 'A') resize();
    render();
  });
  // 分析由原本的停線／履歷按鈕送出，這裡只負責讓回覆在畫面中可見。
  for (const el of [$('stop-analyze'), $('batch-exceptions')]) {
    el.addEventListener('click', event => {
      // 送出後按鈕會立刻鎖住或被重畫，先辨認點擊來源再於送出後定位。
      if (event.target.closest('button.analyze:enabled')) queueMicrotask(() => navigation.go('#hermes-panel'));
    }, {capture:true});
  }
  return {render, go: navigation.go};
}
