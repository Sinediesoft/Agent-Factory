// 架構分層表（P8-5）：每個檔屬於哪一層、在哪個環境執行、可以匯入哪些層與套件。
//   eslint.config.js         依這張表給每層全域變數，並用下面的 architecture/layers 規則擋跨層與套件匯入
//   tools/check-boundaries.mjs 依這張表檢查每個檔恰好屬於一層、靜態循環、受檢檔與部署路徑
// 新檔要先放進這張表，否則兩邊都會失敗。paths 是確切的檔名或以 / 結尾的資料夾，兩層不能列到同一個檔。
//
// env：pure 只用瀏覽器與 Node 共有的語言設施，不碰網路、儲存、navigator 與 globalThis（純模組）；
//      shared 另外可以用 fetch，但不碰單一環境的物件（瀏覽器儲存、document、process）；
//      browser、node、commonjs 各用該環境的全域，tooling 兩邊都認。各 env 的全域與禁用清單在 eslint.config.js
// may：除了自己這層，還可以匯入哪幾層；'*' 不限（工具與測試）
// packages：可以匯入的套件；'node:' 代表 Node 內建模組，'*' 不限
import { join, posix, relative, sep } from 'node:path';

export const ROOT = join(import.meta.dirname, '..');

const ALL = ['contracts', 'domain', 'application', 'client', 'scene', 'ui', 'entry'];

export const LAYERS = {
  // 只有 JSDoc 型別的共用結構，沒有執行時程式
  contracts: { env: 'pure', may: [], packages: [], paths: ['src/contracts/'] },
  // 業務規則與純計算：不碰 DOM、Three.js、HTTP、SQLite 或 Vite
  domain: { env: 'pure', may: ['contracts'], packages: [], paths: [
    'src/domain/', 'src/cnc-front-transfer.js', 'src/config.js', 'src/evidence.js', 'src/execution-ledger.js',
    'src/factory-layout.js', 'src/hermes-timing.js', 'src/layout-diff.js', 'src/machine-status.js', 'src/monitor.js',
    'src/plan-approval.js', 'src/plan-options.js', 'src/plan-state.js', 'src/playback.js', 'src/production-run.js',
    'src/production-status.js', 'src/rail-modules.js', 'src/rail-network.js', 'src/recognition.js', 'src/reschedule.js',
    'src/robot-motion.js', 'src/scenario-readings.js', 'src/sim.js', 'src/track-layout.js', 'src/wire-layout.js',
    'src/work-order.js', 'src/workpiece-marking.js',
  ] },
  // 核准、推進、重試與外部服務的介面：時鐘、讀值、查詢與命令都由呼叫端注入。伺服器（server/runner.js）也用
  application: { env: 'shared', may: ['contracts', 'domain'], packages: [], paths: [
    'src/application/', 'src/agent-tools.js', 'src/changeover.js', 'src/hermes-session.js', 'src/hermes-tools.js',
    'src/production-client.js', 'src/production-driver.js', 'src/run-history.js',
  ] },
  // 只在分頁裡跑的流程：控制權用分頁的 sessionStorage 與 Web Locks，跟隨端看分頁可見性。測試在 Node 注入替身
  client: { env: 'browser', may: ['contracts', 'domain', 'application'], packages: [], paths: [
    'src/control.js', 'src/remote-production.js',
  ] },
  // 共用 3D 場景：模型、貼圖、相機、渲染與釋放。只收場景資料，不做核准、報工、控制權或看板
  scene: { env: 'browser', may: ['contracts', 'domain'], packages: ['three', 'zxing-wasm'], paths: [
    'src/scene/', 'src/factory-display.js', 'src/fixture-model.js', 'src/layout-preview.js', 'src/machining-animation.js',
    'src/rail-model.js', 'src/vision-capture.js',
  ] },
  // 操作介面：DOM、互動與瀏覽器儲存，經應用層下指令
  ui: { env: 'browser', may: ['contracts', 'domain', 'application', 'scene'], packages: ['three'], paths: [
    'src/console/', 'src/studio/', 'src/gantt.js', 'src/hermes-panel.js', 'src/module-editor.js', 'src/option-table.js',
    'src/paint-log.js', 'src/production-analysis.js', 'src/production-bar.js', 'src/production-board.js',
    'src/resource-panel.js', 'src/showcase-panel.js', 'src/stop-panel.js', 'src/vision-overlay.js', 'src/wire-editor.js',
    'src/work-order-panel.js',
  ] },
  // 瀏覽器入口：各自組裝依賴（index.html → main.js → app.js 或取像頁）
  entry: { env: 'browser', may: ALL.filter(l => l !== 'entry'), packages: ['three'], paths: [
    'src/app.js', 'src/capture-page.js', 'src/main.js', 'src/run-mode.js',
  ] },
  // 私有服務與外部服務：HTTP、SQLite、MES、Vision、Hermes。不依賴畫面與場景
  server: { env: 'node', may: ['contracts', 'domain', 'application'], packages: ['node:', 'zxing-wasm'], paths: [
    'server/', 'services/mes/', 'services/production/', 'services/vision/', 'src/hermes-projection.js',
    'src/hermes-server.js', 'src/hermes-sync.js', 'src/production-server.js', 'src/vision-server.js',
  ] },
  // 建置設定、Vite 開發外掛、測試、驗收工具與離線資料產生
  tooling: { env: 'tooling', may: '*', packages: '*', paths: [
    'deploy/smoke/', 'eslint.config.js', 'services/datagen/', 'src/dev-server.js', 'src/evidence-server.js', 'tests/',
    'tools/', 'vite.config.js',
  ] },
  // 舊 2D 基準測試
  legacy: { env: 'commonjs', may: '*', packages: '*', paths: ['test-demo.cjs'] },
};

// 這些資料夾不是原始碼或不進版控，ESLint 與 check-boundaries 都不看
export const IGNORES = ['node_modules/', 'dist/', 'dist-private/', '.local/', '.local-comfy/', '.claude/', '.git/',
  'public/', 'docs/', 'cad/'];

export const SOURCE = /\.(js|mjs|cjs)$/;
// 瀏覽器端可以匯入的資產（Vite 打包）：樣式、圖、模型、wasm、字型。其他不是 JS 的檔（.ts、.json、沒有副檔名）一律不收
const ASSETS = /\.(css|png|jpe?g|webp|svg|glb|gltf|wasm|woff2?)$/;

// 要有 // @ts-check 的檔（tsc 只檢查有這行的檔），寫法同 paths。P8 新開的四個資料夾整個要檢查，之後放進去的檔也一樣：
//   契約、1A 的 domain/、1B 的 application/、1C 與 2B 的 scene/；
// 另外是 3、4 抽出的入口與用戶端、批次領域核心、批次帳寫入路徑與截圖到讀值整條路徑
export const TYPED = [
  'src/contracts/', 'src/domain/', 'src/application/', 'src/scene/',
  'src/capture-page.js', 'src/main.js',                        // 3
  'src/production-client.js', 'src/run-history.js',            // 4
  'src/plan-approval.js', 'src/production-driver.js', 'src/production-run.js', 'src/recognition.js',
  'services/production/store.js',
  'server/capture.js', 'server/runner.js', 'services/vision/service.js', 'src/vision-capture.js', 'src/vision-server.js',
];

// 兩個 workflow（Node 22 的 deploy.yml、Node 24 的 images.yml）都要跑的檢查
export const CHECKS = ['npm run lint', 'npm run typecheck', 'npm run check:boundaries', 'npm test'];

// path 是否落在表的一項（確切檔名，或以 / 結尾的資料夾）
export const matches = (path, entry) => entry.endsWith('/') ? path.startsWith(entry) : path === entry;
// 一個檔屬於哪幾層（正常恰好一層）
export const layersOf = path => Object.keys(LAYERS).filter(name => LAYERS[name].paths.some(entry => matches(path, entry)));
export const layerOf = path => layersOf(path)[0] ?? null;

// 匯入字串指的套件：node:fs → node:，three/addons/x → three，@scope/pkg/x → @scope/pkg
export const packageOf = spec => spec.startsWith('node:') ? 'node:'
  : spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

export const toPosix = path => path.split(sep).join('/');
// 相對匯入解析成專案內路徑（posix）；Vite 的 ?url、?inline 先去掉。回 null 是指到專案外
export function resolveImport(file, spec) {
  const target = posix.normalize(posix.join(posix.dirname(file), spec.split('?')[0]));
  return target.startsWith('../') ? null : target;
}

// 一個匯入違反哪條規則；沒問題回 null。file 是專案內的 posix 路徑，spec 是匯入字串
export function importProblem(file, spec) {
  const from = layerOf(file);
  if (!from) return `${file} 沒有分層：先加進 tools/architecture.mjs`;
  const layer = LAYERS[from];
  if (!/^\.{1,2}\//.test(spec)) {
    if (layer.packages === '*' || layer.packages.includes(packageOf(spec))) return null;
    return `${from} 層不可匯入套件 ${spec}`;
  }
  const target = resolveImport(file, spec);
  if (!target) return `匯入指到專案外：${spec}`;
  // 圖檔、wasm 等資產只給瀏覽器端（Vite 打包）與工具
  if (!SOURCE.test(target))
    return layer.may === '*' || (layer.env === 'browser' && ASSETS.test(target)) ? null : `${from} 層不可匯入 ${target}（不是 JS，也不是瀏覽器端的資產）`;
  const to = layerOf(target);
  if (!to) return `${target} 沒有分層：先加進 tools/architecture.mjs`;
  if (to === from || layer.may === '*' || layer.may.includes(to)) return null;
  return `${from} 層不可匯入 ${to} 層（${target}）`;
}

// 匯入字串：字面字串，或沒有代入值的樣板字串；組出來的回 undefined（分層看不到）
export const specOf = node => node?.type === 'Literal' ? node.value
  : node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : undefined;

// ESLint 規則：每個 import／export from／import()／require() 都要符合 importProblem；不限匯入的層以外，import() 要用字面字串
export const architecture = {
  rules: {
    layers: {
      meta: { type: 'problem', schema: [], docs: { description: '依 tools/architecture.mjs 檢查跨層與套件匯入' } },
      create(context) {
        const file = toPosix(relative(ROOT, context.filename));
        if (!layerOf(file)) {
          context.report({ loc: { line: 1, column: 0 }, message: `${file} 沒有分層：先加進 tools/architecture.mjs` });
          return {};
        }
        const loaders = new Set(['require']); // require，以及 createRequire 回傳的函式
        const check = (node, source = node.source) => {
          const spec = specOf(source);
          if (typeof spec !== 'string') return;
          const problem = importProblem(file, spec);
          if (problem) context.report({ node: source, message: problem });
        };
        return {
          ImportDeclaration: check, ExportNamedDeclaration: check, ExportAllDeclaration: check,
          ImportExpression(node) {
            if (specOf(node.source) === undefined && LAYERS[layerOf(file)].may !== '*')
              return context.report({ node: node.source, message: '動態匯入要用字面字串，分層檢查才看得到' });
            check(node);
          },
          VariableDeclarator(node) { if (node.init?.callee?.name === 'createRequire' && node.id.type === 'Identifier') loaders.add(node.id.name); },
          CallExpression(node) { if (loaders.has(node.callee.name)) check(node, node.arguments[0]); },
        };
      },
    },
  },
};
