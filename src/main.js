// @ts-check
// 頁面入口（P8-3）：私有服務的取像頁（/?capture）只建 3D 場景與批次快照（capture-page.js），其他都是操作頁（app.js）。
// 在掛載介面、讀取儲存、取得控制權之前分流，兩邊各自載入，取像頁不載控制台。
// 取像頁的 window.factoryCapture 在這裡同步掛上：CDP 在 load 之後馬上等 ready（server/capture.js），那時動態匯入可能還沒好
import { SERVICES } from './run-mode.js';

if (SERVICES && new URLSearchParams(location.search).has('capture')) {
  const page = import('./capture-page.js').then(m => m.mountCapturePage());
  /** @type {Window & { factoryCapture?: import('./contracts/capture.js').CapturePage }} */ (window).factoryCapture = {
    ready: page.then(p => p.ready),
    open: view => page.then(p => p.open(view)),
    shoot: request => page.then(p => p.shoot(request)),
  };
} else import('./app.js');
