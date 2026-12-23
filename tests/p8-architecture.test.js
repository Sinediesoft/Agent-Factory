// P8-5 架構檢查的反例。在暫存副本埋一個違規，跑真正的檢查指令（ESLint、tsc、tools/check-boundaries.mjs），
// 要非零退出、訊息指出原因；什麼都沒埋的副本三項都通過。規則被放寬或檢查壞掉時這裡會失敗。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const COPIED = ['src', 'server', 'services', 'tools', 'tests', 'deploy', '.github', '.dockerignore', 'package.json',
  'package-lock.json', 'tsconfig.json', 'eslint.config.js', 'vite.config.js', 'test-demo.cjs', 'index.html', 'studio.html',
  'app.html', 'factory-agent-proposal.html', 'docs/visuals/vision-report-failures.png', 'public/fonts/barlow-condensed-bold-latin.woff2'];
const COMMANDS = {
  lint: file => ['node_modules/eslint/bin/eslint.js', file],
  typecheck: () => ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'],
  boundaries: () => ['tools/check-boundaries.mjs'],
};
const prepend = text => s => text + s;
const replace = (from, to) => s => { assert.ok(s.includes(from), `找不到要改的「${from}」`); return s.replace(from, to); };

// files：路徑 → 改原檔的函式、新檔內容，或 null 刪掉
const CASES = [
  // ESLint：純模組不碰 SQLite、Three.js、畫面與環境專屬全域；跨層與未分層
  { name: '純模組匯入 node:sqlite', check: 'lint', file: 'src/production-run.js',
    files: { 'src/production-run.js': prepend("import { DatabaseSync } from 'node:sqlite';\nexport const db = DatabaseSync;\n") },
    expect: /domain 層不可匯入套件 node:sqlite/ },
  { name: '純模組匯入 three', check: 'lint', file: 'src/sim.js',
    files: { 'src/sim.js': prepend("import * as THREE from 'three';\nexport const three = THREE;\n") }, expect: /domain 層不可匯入套件 three/ },
  { name: '純模組匯入畫面模組', check: 'lint', file: 'src/plan-state.js',
    files: { 'src/plan-state.js': prepend("export { mountProductionBar } from './production-bar.js';\n") }, expect: /domain 層不可匯入 ui 層/ },
  { name: '純模組引用 DOM', check: 'lint', file: 'src/production-run.js',
    files: { 'src/production-run.js': s => `${s}\nexport const title = () => document.title;\n` }, expect: /'document' is not defined/ },
  { name: '純模組引用 Node 的 process', check: 'lint', file: 'src/recognition.js',
    files: { 'src/recognition.js': s => `${s}\nexport const env = () => process.env.HOME;\n` }, expect: /'process' is not defined/ },
  { name: '場景匯入驅動端（報工）', check: 'lint', file: 'src/scene/scene-data.js',
    files: { 'src/scene/scene-data.js': prepend("export { createProductionDriver } from '../production-driver.js';\n") },
    expect: /scene 層不可匯入 application 層/ },
  { name: '伺服器匯入場景', check: 'lint', file: 'server/runner.js',
    files: { 'server/runner.js': prepend("export { createSceneCapture } from '../src/scene/capture.js';\n") }, expect: /server 層不可匯入 scene 層/ },
  { name: '新檔沒有分層', check: 'lint', file: 'src/new-module.js',
    files: { 'src/new-module.js': 'export const x = 1;\n' }, expect: /src\/new-module\.js 沒有分層/ },
  // 純模組不碰網路與儲存，也不能經 globalThis 繞過；共用層要能在 Node 跑
  { name: '純模組用 localStorage', check: 'lint', file: 'src/recognition.js',
    files: { 'src/recognition.js': s => `${s}\nexport const save = () => localStorage.setItem('k', '1');\n` }, expect: /Unexpected use of 'localStorage'/ },
  { name: '純模組呼叫 fetch', check: 'lint', file: 'src/plan-state.js',
    files: { 'src/plan-state.js': s => `${s}\nexport const load = () => fetch('/production/runs');\n` }, expect: /Unexpected use of 'fetch'/ },
  { name: '純模組經 globalThis 拿 document', check: 'lint', file: 'src/production-run.js',
    files: { 'src/production-run.js': s => `${s}\nexport const title = () => globalThis.document.title;\n` }, expect: /Unexpected use of 'globalThis'/ },
  { name: '應用層經 globalThis 拿 document', check: 'lint', file: 'src/production-driver.js',
    files: { 'src/production-driver.js': s => `${s}\nexport const hidden = () => globalThis.document.hidden;\n` },
    expect: /'globalThis\.document' is restricted/ },
  { name: '應用層用 sessionStorage', check: 'lint', file: 'src/run-history.js',
    files: { 'src/run-history.js': s => `${s}\nexport const saved = () => sessionStorage.getItem('k');\n` }, expect: /Unexpected use of 'sessionStorage'/ },
  // 行內設定一律無效：整檔、單條規則、宣告全域與單行停用都關不掉檢查
  { name: '整檔關閉 ESLint', check: 'lint', file: 'src/sim.js',
    files: { 'src/sim.js': prepend("/* eslint-disable */\nimport 'node:sqlite';\n") }, expect: /domain 層不可匯入套件 node:sqlite/ },
  { name: '行內關掉分層規則', check: 'lint', file: 'src/sim.js',
    files: { 'src/sim.js': prepend("/* eslint architecture/layers: off */\nimport 'node:sqlite';\n") }, expect: /domain 層不可匯入套件 node:sqlite/ },
  { name: '單行停用分層規則', check: 'lint', file: 'src/sim.js',
    files: { 'src/sim.js': prepend("// eslint-disable-next-line architecture/layers\nimport 'node:sqlite';\n") }, expect: /domain 層不可匯入套件 node:sqlite/ },
  { name: '行內宣告 document', check: 'lint', file: 'src/production-run.js',
    files: { 'src/production-run.js': s => `/* global document */\n${s}\nexport const title = () => document.title;\n` }, expect: /'document' is not defined/ },
  // 分層看得到的匯入寫法：樣板字串、createRequire；看不到的（組出來的字串）直接擋
  { name: '樣板字串的動態匯入', check: 'lint', file: 'src/recognition.js',
    files: { 'src/recognition.js': s => `${s}\nexport const load = () => import(\`node:sqlite\`);\n` }, expect: /domain 層不可匯入套件 node:sqlite/ },
  { name: '組出來的動態匯入', check: 'lint', file: 'src/recognition.js',
    files: { 'src/recognition.js': s => `${s}\nexport const load = name => import(name);\n` }, expect: /動態匯入要用字面字串/ },
  { name: '伺服器用 createRequire 載 three', check: 'lint', file: 'server/static.js',
    files: { 'server/static.js': prepend("import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const three = load('three');\n") },
    expect: /server 層不可匯入套件 three/ },
  { name: '伺服器用 CommonJS 的 __dirname', check: 'lint', file: 'server/static.js',
    files: { 'server/static.js': s => `${s}\nexport const here = () => __dirname;\n` }, expect: /'__dirname' is not defined/ },
  { name: '畫面匯入 TypeScript 檔', check: 'lint', file: 'src/gantt.js',
    files: { 'src/gantt.js': prepend("import './helper.ts';\n"), 'src/helper.ts': 'export const x = 1;\n' }, expect: /ui 層不可匯入 src\/helper\.ts/ },
  // tsc：錯版號型別、漏必要欄位、Blob／base64／Buffer 混用
  { name: '版號寫成字串', check: 'typecheck', files: { 'src/production-run.js': replace('revisions: [{ revision: 1,', "revisions: [{ revision: '1',") },
    expect: /src\/production-run\.js\(\d+,\d+\): error TS2322/ },
  { name: '核准漏了增購總額', check: 'typecheck', files: { 'src/plan-approval.js': replace(', purchaseTotal: total(purchases) }', ' }') },
    expect: /src\/plan-approval\.js.*purchaseTotal/ },
  { name: '取像頁回 Blob 而不是 base64', check: 'typecheck',
    files: { 'src/capture-page.js': replace('return { png: await base64(png), timing };', 'return { png, timing };') },
    expect: /src\/capture-page\.js\(\d+,\d+\): error TS2322/ },
  { name: '伺服器把 base64 當 Buffer', check: 'typecheck',
    files: { 'server/capture.js': replace("png: Buffer.from(out.png, 'base64')", 'png: out.png') }, expect: /server\/capture\.js\(\d+,\d+\): error TS2322/ },
  { name: 'Vision 收到 base64 字串', check: 'typecheck',
    files: { 'server/runner.js': replace('attempt, png: shot.png })', "attempt, png: shot.png.toString('base64') })") },
    expect: /server\/runner\.js\(\d+,\d+\): error TS2322/ },
  { name: 'Vision 路由把 base64 送去辨識', check: 'typecheck',
    files: { 'src/vision-server.js': replace("attempt: Number(q.get('attempt')), png });", "attempt: Number(q.get('attempt')), png: png.toString('base64') });") },
    expect: /src\/vision-server\.js\(\d+,\d+\): error TS2322/ },
  // 兩種生產服務來源都要符合驅動端的 LedgerApi；訊息的第二行才寫缺哪一欄，所以比對錯誤行與內容兩處
  { name: '直連來源少了 latest', check: 'typecheck',
    files: { 'src/production-client.js': replace("  latest: async () => ({ ok: true, id: ledger.latestRunId() }),\n", '') },
    expect: /src\/production-client\.js\(\d+,\d+\): error TS2741/, detail: /Property 'latest' is missing/ },
  { name: 'HTTP 來源少了 mes', check: 'typecheck',
    files: { 'src/production-client.js': replace("    mes: (id, method, body = {}) => call('POST', `/runs/${id}/mes/${method}`, body),\n", '') },
    expect: /src\/production-client\.js\(\d+,\d+\): error TS1360/, detail: /Property 'mes' is missing/ },
  { name: '驅動端事件漏了排程版號', check: 'typecheck',
    files: { 'src/production-driver.js': replace('order_id: batch.run.orderId, schedule_revision: batch.state.revision, type, ...fields });', 'order_id: batch.run.orderId, type, ...fields });') },
    expect: /src\/production-driver\.js\(\d+,\d+\): error TS2345/, detail: /Property 'schedule_revision' is missing/ },
  { name: '批次帳寫入的版號是字串', check: 'typecheck',
    files: { 'services/production/store.js': replace('revisions: [{ ...first, revision: 1,', "revisions: [{ ...first, revision: '1',") },
    expect: /services\/production\/store\.js\(\d+,\d+\): error TS2322/ },
  // check-boundaries：整個專案
  { name: '靜態循環', check: 'boundaries', files: { 'src/production-run.js': prepend("import './reschedule.js';\n") },
    expect: /靜態循環：src\/production-run\.js → src\/reschedule\.js/ },
  { name: '新檔沒有分層（整體）', check: 'boundaries', files: { 'src/new-module.js': 'export const x = 1;\n' }, expect: /src\/new-module\.js 沒有分層/ },
  { name: '受檢檔拿掉 @ts-check', check: 'boundaries', files: { 'src/run-history.js': replace('// @ts-check\n', '') },
    expect: /src\/run-history\.js 要有 \/\/ @ts-check/ },
  { name: '整檔關閉型別檢查', check: 'boundaries', files: { 'src/sim.js': prepend('// @ts-nocheck\n') }, expect: /src\/sim\.js 整檔關閉型別檢查/ },
  { name: '型別資料夾的新檔沒有 @ts-check', check: 'boundaries', files: { 'src/domain/new-rule.js': 'export const x = 1;\n' },
    expect: /src\/domain\/new-rule\.js 要有 \/\/ @ts-check/ },
  { name: '契約檔有執行碼', check: 'boundaries', files: { 'src/contracts/production.js': s => `${s}export const LIMIT = 1;\n` },
    expect: /src\/contracts\/production\.js 只能有型別/ },
  { name: '測試檔放進子資料夾', check: 'boundaries', files: { 'tests/more/extra.test.js': "import 'node:test';\n" },
    expect: /tests\/more\/extra\.test\.js 不在 tests\/ 第一層/ },
  { name: '測試檔叫 .spec.js', check: 'boundaries', files: { 'tests/extra.spec.js': "import 'node:test';\n" },
    expect: /tests\/extra\.spec\.js 不在 tests\/ 第一層/ },
  { name: 'HTML 沒列進 Vite 入口', check: 'boundaries', files: { 'extra.html': '<!doctype html>\n' }, expect: /extra\.html 不是 Vite 入口/ },
  { name: '私有服務用到開發依賴', check: 'boundaries', files: { 'server/static.js': prepend("import 'vite';\n") },
    expect: /私有服務要用套件 vite，但它不在 dependencies/ },
  { name: '私有服務用到映像外的檔', check: 'boundaries', files: { 'server/index.js': prepend("import '../services/datagen/score.mjs';\n") },
    expect: /私有服務要用 services\/datagen\/score\.mjs，但它進不了映像的執行階段/ },
  { name: '瀏覽器匯入測資', check: 'boundaries', files: { 'src/main.js': prepend("import '../tests/json-schema.js';\n") },
    expect: /建置要用 tests\/json-schema\.js，但它進不了映像的建置階段/ },
  { name: 'HTML 的 src 寫在 type 前面', check: 'boundaries',
    files: { 'studio.html': replace('<script type="module" src="/src/studio/studio.js"></script>',
      '<script type="module" src="/src/studio/studio.js"></script>\n  <script src="/tests/json-schema.js" type="module"></script>') },
    expect: /建置要用 tests\/json-schema\.js/ },
  { name: '.dockerignore 開頭寫斜線', check: 'boundaries', files: { '.dockerignore': s => `${s}/src/scene\n` },
    expect: /\.dockerignore 的 \/src\/scene 這裡判斷不了/ },
  { name: '公開目錄放了環境檔', check: 'boundaries', files: { 'public/.env.local': 'SECRET=x\n' }, expect: /public\/\.env\.local 會原樣複製進公開建置/ },
  { name: '公開目錄放了測資', check: 'boundaries', files: { 'public/orders.json': '{}\n' }, expect: /public\/orders\.json 會原樣複製進公開建置/ },
  { name: '映像 workflow 少了觸發路徑', check: 'boundaries', files: { '.github/workflows/images.yml': replace("      - 'tools/**'\n", '') },
    expect: /改 tools\/architecture\.mjs 不會觸發 \.github\/workflows\/images\.yml/ },
  { name: 'Pages workflow 少了型別檢查', check: 'boundaries',
    files: { '.github/workflows/deploy.yml': replace('      - run: npm run typecheck\n', '') }, expect: /deploy\.yml 沒有跑 npm run typecheck/ },
  { name: 'workflow 的檢查被註解掉', check: 'boundaries',
    files: { '.github/workflows/deploy.yml': replace('      - run: npm run lint\n', '      # - run: npm run lint\n') }, expect: /deploy\.yml 沒有跑 npm run lint/ },
  { name: '改了 P6 凍結檔', check: 'boundaries', files: { 'services/vision/decode.js': s => `${s}// 只加一行註解\n` },
    expect: /P6 凍結檔 services\/vision\/decode\.js 跟 services\/datagen\/freeze\.json 不符/ },
  { name: '多一張 P6 樣板', check: 'boundaries', files: { 'services/vision/glyphs/glyph-A.png': 'x' },
    expect: /P6 凍結檔 services\/vision\/glyphs\/glyph-A\.png 跟 services\/datagen\/freeze\.json 不符/ },
  { name: 'P6 凍結檔列進 TYPED', check: 'boundaries',
    files: { 'tools/architecture.mjs': replace("'src/production-driver.js', 'src/production-run.js',\n", "'src/production-driver.js', 'src/production-run.js', 'src/recognition.js',\n") },
    expect: /P6 凍結檔 src\/recognition\.js 不能列進 TYPED/ },
  { name: 'workflow 的檢查失敗也放行', check: 'boundaries',
    files: { '.github/workflows/images.yml': replace('      - run: npm run check:boundaries\n', '      - run: npm run check:boundaries\n        continue-on-error: true\n') },
    expect: /images\.yml 的 npm run check:boundaries 會被略過或失敗也放行/ },
];

let copy;
before(() => {
  copy = mkdtempSync(join(tmpdir(), 'p8-architecture-'));
  for (const path of COPIED) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    cpSync(join(ROOT, path), join(copy, path), { recursive: true });
  }
  mkdirSync(join(copy, 'public'), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(copy, 'node_modules'), 'dir');
});
after(() => rmSync(copy, { recursive: true, force: true }));

const run = (check, file) => {
  const out = spawnSync(process.execPath, COMMANDS[check](file), { cwd: copy, encoding: 'utf8' });
  return { status: out.status, output: out.stdout + out.stderr };
};
// 改完跑，跑完不論結果都還原
function planted(files, fn) {
  const saved = Object.keys(files).map(path => [path, existsSync(join(copy, path)) ? readFileSync(join(copy, path), 'utf8') : null]);
  try {
    for (const [path, change] of Object.entries(files)) {
      const target = join(copy, path), original = existsSync(target) ? readFileSync(target, 'utf8') : null;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, typeof change === 'function' ? change(original) : change);
    }
    return fn();
  } finally {
    for (const [path, content] of saved) content === null ? rmSync(join(copy, path), { force: true }) : writeFileSync(join(copy, path), content);
  }
}

// 報告（diagnostic）記下每個指令的退出碼與命中的那一行，當作非零退出的證據
test('沒埋違規的副本：ESLint、tsc 與架構檢查都通過', t => {
  for (const [check, args] of [['lint', '.'], ['typecheck'], ['boundaries']]) {
    const { status, output } = run(check, args);
    t.diagnostic(`${check} exit ${status}`);
    assert.equal(status, 0, `${check} 應通過：\n${output.slice(-2000)}`);
  }
});

for (const c of CASES)
  test(`反例：${c.name}`, t => planted(c.files, () => {
    const { status, output } = run(c.check, c.file);
    t.diagnostic(`${c.check} exit ${status}｜${output.split('\n').find(line => c.expect.test(line))?.trim() ?? '（沒有命中）'}`);
    assert.notEqual(status, 0, `${c.check} 應失敗：\n${output.slice(-1500)}`);
    assert.match(output, c.expect);
    if (c.detail) assert.match(output, c.detail);
  }));
