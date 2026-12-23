// ESLint（P8-5）。分層與每層的環境都來自 tools/architecture.mjs，這裡只把表轉成設定：
//   未宣告變數（no-undef）依各層的環境判斷：純模組只認瀏覽器與 Node 共有的全域，引用 document、window、process 就失敗
//   pure、shared 另外禁用網路、瀏覽器儲存與 globalThis 上的單一環境物件，免得用 globalThis.document 繞過 no-undef
//   architecture/layers 擋跨層匯入與未列的套件（例如純模組匯入 node:sqlite、three 或畫面模組）
// 行內設定一律無效（noInlineConfig）：不能用註解關規則或宣告全域，要例外就寫在這個檔
import js from '@eslint/js';
import globals from 'globals';
import { frozenFiles } from './services/datagen/freeze.mjs';
import { IGNORES, LAYERS, architecture } from './tools/architecture.mjs';

// 工具會把函式送進瀏覽器執行（page.evaluate），所以工具另外認得瀏覽器的全域。ESM 沒有 require、__dirname，用 nodeBuiltin
const GLOBALS = { pure: globals['shared-node-browser'], shared: globals['shared-node-browser'], browser: globals.browser,
  node: globals.nodeBuiltin, tooling: { ...globals.nodeBuiltin, ...globals.browser }, commonjs: globals.node };
const BROWSER_STATE = ['localStorage', 'sessionStorage', 'Storage', 'navigator', 'Navigator'];
const NETWORK = ['fetch', 'WebSocket', 'BroadcastChannel'];
const ONE_HOST = ['document', 'window', 'self', 'location', 'localStorage', 'sessionStorage', 'navigator', 'process', 'Buffer', 'require'];
const restrict = (names, message) => ['error', ...names.map(name => ({ name, message }))];
const RULES = {
  pure: { 'no-restricted-globals': restrict([...BROWSER_STATE, ...NETWORK, 'globalThis'], '純模組不碰執行環境：網路、儲存與瀏覽器物件由呼叫端注入') },
  shared: {
    'no-restricted-globals': restrict(BROWSER_STATE, '共用層也在 Node 跑：瀏覽器儲存與 navigator 由呼叫端注入，只在分頁跑的流程放 client 層'),
    'no-restricted-properties': ['error', ...ONE_HOST.map(property => ({ object: 'globalThis', property, message: '共用層不經 globalThis 拿單一環境的物件' }))],
  },
};
const glob = entry => entry.endsWith('/') ? `${entry}**/*.{js,mjs,cjs}` : entry;

export default [
  { ignores: IGNORES },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...js.configs.recommended,
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: {} },
    linterOptions: { noInlineConfig: true },
    plugins: { architecture },
    rules: {
      ...js.configs.recommended.rules,
      'architecture/layers': 'error',
      // 專案慣例：解構時用剩餘屬性去掉欄位、刻意忽略的 catch、介面文字裡的全形空白
      'no-unused-vars': ['error', { ignoreRestSiblings: true, caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-irregular-whitespace': ['error', { skipStrings: true, skipTemplates: true, skipComments: true }],
    },
  },
  // 還沒有檔案的層不產生設定：ESLint 不收空的 files
  ...Object.values(LAYERS).filter(({ paths }) => paths.length).map(({ env, paths }) => ({
    files: paths.map(glob),
    languageOptions: { globals: GLOBALS[env], ...(env === 'commonjs' && { sourceType: 'commonjs' }) },
    rules: RULES[env] ?? {},
  })),
  // P6 凍結檔的位元組不能改（check:boundaries 核對），只要改寫法、不影響行為的規則對它們不套；分層與全域照常檢查
  { files: frozenFiles(import.meta.dirname).filter(file => /\.(js|mjs|cjs)$/.test(file)), rules: { 'no-useless-assignment': 'off' } },
  // tools/studio-export.mjs 匯出單檔時用 Vite define 注入圖示表
  { files: ['src/studio/views.js'], languageOptions: { globals: { __STUDIO_ICONS__: 'readonly' } } },
];
