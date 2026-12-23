// 架構與部署路徑檢查（P8-5，npm run check:boundaries）。單檔的跨層匯入由 ESLint 檢查，這裡看整個專案：
//   1. 每個原始檔恰好屬於 tools/architecture.mjs 的一層，表裡每一項都還找得到檔
//   2. 相對匯入都找得到檔，靜態匯入沒有循環（動態 import() 由建置與瀏覽器測試涵蓋）
//   3. TYPED 列的檔都有 // @ts-check；沒有整檔關閉檢查（@ts-nocheck、檔案層級的 eslint-disable）；P6 凍結檔沒改過、不在 TYPED
//   4. 測試檔都在 tests/ 第一層，npm test 找得到
//   5. 根目錄的每個 HTML 都是 Vite 入口；瀏覽器入口與 vite.config.js 用到的檔都進得了映像的建置階段，
//      server/index.js 用到的檔都進得了執行階段，套件只用正式依賴；public/ 沒有環境檔、資料庫或金鑰
//   6. 有路徑篩選的 workflow，改到上面這些檔都會觸發；兩個 workflow 都跑 CHECKS 列的指令
// 加 --list 印出每個檔的分層。有問題時 exit 1。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as espree from 'espree';
import { FREEZE, changedFiles, frozenFiles } from '../services/datagen/freeze.mjs';
import { CHECKS, IGNORES, LAYERS, ROOT, SOURCE, TYPED, layerOf, layersOf, matches, packageOf, resolveImport, specOf, toPosix } from './architecture.mjs';

const problems = [];
const problem = text => problems.push(text);
const read = path => readFileSync(join(ROOT, path), 'utf8');

function walk(dir, skip = [], out = []) {
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = dir ? `${dir}/${name}` : name;
    if (name === 'node_modules' || name === '.DS_Store' || skip.some(i => `${path}/`.startsWith(i))) continue;
    if (statSync(join(ROOT, path)).isDirectory()) walk(path, skip, out);
    else out.push(path);
  }
  return out;
}
const files = walk('', IGNORES);
const sources = files.filter(f => SOURCE.test(f)).sort();

// 1. 分層
for (const file of sources) {
  const layers = layersOf(file);
  if (layers.length !== 1) problem(layers.length ? `${file} 同時列在 ${layers.join('、')}` : `${file} 沒有分層：先加進 tools/architecture.mjs`);
}
for (const [name, { paths }] of Object.entries(LAYERS))
  for (const entry of paths)
    if (!sources.some(f => entry.endsWith('/') ? f.startsWith(entry) : f === entry)) problem(`分層表 ${name} 的 ${entry} 找不到原始檔`);

// 2. 匯入圖：static 是 import／export from 與 CJS 的 require，dynamic 是字面字串的 import()
function visit(node, fn) {
  if (!node || typeof node.type !== 'string') return;
  fn(node);
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value]) if (child && typeof child === 'object') visit(child, fn);
}
const graph = new Map();
for (const file of sources) {
  const ast = espree.parse(read(file), { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'commonjs' : 'module', comment: true });
  const entry = { static: [], dynamic: [], packages: [], comments: ast.comments, first: ast.body[0]?.start ?? Infinity };
  const add = (spec, kind) => {
    if (typeof spec !== 'string') return;
    if (!/^\.{1,2}\//.test(spec)) return entry.packages.push(spec);
    const target = resolveImport(file, spec);
    if (!target || !existsSync(join(ROOT, target))) return problem(`${file} 匯入的 ${spec} 找不到`);
    entry[kind].push(target);
  };
  visit(ast, node => {
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)) add(node.source?.value, 'static');
    else if (node.type === 'ImportExpression') add(specOf(node.source), 'dynamic');
    else if (node.type === 'CallExpression' && node.callee.name === 'require') add(specOf(node.arguments[0]), 'static');
  });
  graph.set(file, entry);
}

// 靜態循環（Tarjan 強連通分量）
const cycles = [];
{
  const index = new Map(), low = new Map(), stack = [], on = new Set();
  let next = 0;
  const strong = file => {
    index.set(file, next); low.set(file, next++); stack.push(file); on.add(file);
    for (const to of graph.get(file).static.filter(t => graph.has(t))) {
      if (!index.has(to)) { strong(to); low.set(file, Math.min(low.get(file), low.get(to))); }
      else if (on.has(to)) low.set(file, Math.min(low.get(file), index.get(to)));
    }
    if (low.get(file) !== index.get(file)) return;
    const group = [];
    let member;
    do { member = stack.pop(); on.delete(member); group.push(member); } while (member !== file);
    if (group.length > 1 || graph.get(file).static.includes(file)) cycles.push(group.sort());
  };
  for (const file of sources) if (!index.has(file)) strong(file);
}
for (const group of cycles) problem(`靜態循環：${group.join(' → ')}`);

// 3. 型別檢查涵蓋與整檔關閉（行內的 ESLint 設定由 eslint.config.js 的 noInlineConfig 讓它無效）
const typed = sources.filter(f => graph.get(f).comments.some(c => c.type === 'Line' && c.value.trim() === '@ts-check' && c.start < graph.get(f).first));
for (const file of sources.filter(f => TYPED.some(entry => matches(f, entry))))
  if (!typed.includes(file)) problem(`${file} 要有 // @ts-check（tools/architecture.mjs 的 TYPED）`);
for (const entry of TYPED) if (!sources.some(f => matches(f, entry))) problem(`TYPED 的 ${entry} 找不到原始檔`);
for (const file of sources)
  for (const c of graph.get(file).comments) if (/^\s*@ts-nocheck/.test(c.value)) problem(`${file} 整檔關閉型別檢查（@ts-nocheck）`);
// P6 凍結檔跟 P6 驗收用同一個比對（services/datagen/freeze.mjs）：改過、刪掉或多一張樣板，P6 就拒跑，所以也不能列進 TYPED。
// 照片清單在 .local/，不進版控，這裡不比
for (const file of changedFiles({ ...JSON.parse(read(FREEZE)), photo_manifests: {} }, ROOT))
  problem(`P6 凍結檔 ${file} 跟 ${FREEZE} 不符（改過、刪掉或新增）：凍結後不能改，要改就照 P6 計畫重新凍結並換種子`);
for (const file of frozenFiles(ROOT)) if (TYPED.some(entry => matches(file, entry))) problem(`P6 凍結檔 ${file} 不能列進 TYPED：加 // @ts-check 會改到凍結的位元組`);
// 契約只放 JSDoc 型別：整個檔只能有一行 export {}
for (const file of sources.filter(f => layerOf(f) === 'contracts')) {
  const body = espree.parse(read(file), { ecmaVersion: 'latest', sourceType: 'module' }).body;
  if (body.length !== 1 || body[0].type !== 'ExportNamedDeclaration' || body[0].declaration || body[0].source || body[0].specifiers.length)
    problem(`${file} 只能有型別（JSDoc 與一行 export {}），不能有執行時的程式`);
}

// 4. 測試探索：npm test 只收 tests/*.test.js
const pkg = JSON.parse(read('package.json'));
for (const file of files.filter(f => /\.(test|spec)\.[cm]?js$/.test(f)))
  if (!/^tests\/[^/]+\.test\.js$/.test(file)) problem(`${file} 不在 tests/ 第一層或副檔名不是 .test.js，npm test 找不到`);
if (!pkg.scripts.test.includes('tests/*.test.js')) problem('npm test 沒有收 tests/*.test.js');

// 5. Vite 入口與映像
const viteConfig = (await import(pathToFileURL(join(ROOT, 'vite.config.js')).href)).default;
const vite = typeof viteConfig === 'function' ? viteConfig({ mode: 'private', command: 'build' }) : viteConfig;
const inputs = Object.values(vite.build.rollupOptions.input).map(p => toPosix(relative(ROOT, p)));
for (const html of files.filter(f => /^[^/]+\.html$/.test(f))) if (!inputs.includes(html)) problem(`${html} 不是 Vite 入口（vite.config.js 的 input）`);

// .dockerignore：先排除全部再逐項放回；只支援這個檔用到的寫法，遇到其他寫法就報錯，免得判斷錯
const ignoreRules = read('.dockerignore').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  .map(line => ({ keep: line.startsWith('!'), pattern: line.replace(/^!/, '') }));
for (const { pattern } of ignoreRules)
  if (pattern !== '*' && !/^(\*\*\/)?[\w.-][\w.\-/]*$/.test(pattern)) problem(`.dockerignore 的 ${pattern} 這裡判斷不了，請改寫檢查`);
const inContext = path => {
  let keep = true;
  for (const { keep: k, pattern } of ignoreRules) {
    const hit = pattern === '*' || path === pattern || path.startsWith(`${pattern}/`)
      || (pattern.startsWith('**/') && path.split('/').includes(pattern.slice(3)));
    if (hit) keep = k;
  }
  return keep;
};
// Dockerfile 各階段 COPY 的來源（不含 --from 的）
const stages = read('deploy/factory.Dockerfile').split(/^FROM .*$/m).slice(1).map(text => [...text.matchAll(/^COPY (?!--from)(.+)$/gm)]
  .flatMap(([, args]) => args.trim().split(/\s+/).slice(0, -1).map(p => p.replace(/^\.\//, '').replace(/\/$/, ''))));
const [buildStage, runStage] = [stages[0], stages.at(-1)];
const copied = (sourcesOfStage, path) => sourcesOfStage.some(s => path === s || path.startsWith(`${s}/`));

// 從入口沿著靜態與動態匯入走到底，回 { files, packages }
function closure(entries) {
  const seen = new Set(), packages = new Set(), queue = [...entries];
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const entry = graph.get(file);
    if (!entry) continue;
    entry.packages.forEach(p => packages.add(p));
    queue.push(...entry.static, ...entry.dynamic);
  }
  return { files: [...seen].sort(), packages: [...packages].sort() };
}
const scripts = inputs.flatMap(html => [...read(html).matchAll(/<script\b([^>]*)>/g)].map(([, attrs]) => attrs)
  .filter(attrs => /\btype="module"/.test(attrs)).map(attrs => /\bsrc="\/([^"]+)"/.exec(attrs)?.[1]).filter(Boolean));
const browser = closure([...scripts, 'vite.config.js']);
for (const file of [...inputs, ...browser.files])
  if (!inContext(file) || !copied(buildStage, file)) problem(`建置要用 ${file}，但它進不了映像的建置階段（.dockerignore 或 COPY）`);
const runtime = closure(['server/index.js']);
for (const file of runtime.files)
  if (!inContext(file) || !copied(runStage, file)) problem(`私有服務要用 ${file}，但它進不了映像的執行階段（.dockerignore 或 COPY）`);
for (const spec of runtime.packages)
  if (packageOf(spec) !== 'node:' && !Object.hasOwn(pkg.dependencies ?? {}, packageOf(spec)))
    problem(`私有服務要用套件 ${spec}，但它不在 dependencies（映像只裝正式依賴）`);
// public/ 原樣複製進公開建置：只收圖、模型、影片、字型、授權文字與靜態頁，環境檔、測資 JSON、資料庫、金鑰與 JS 都擋
const PUBLIC = /\/[^/.][^/]*\.(png|jpe?g|webp|svg|ico|glb|gltf|webm|mp4|woff2?|txt|html)$/;
for (const file of walk('public')) if (!PUBLIC.test(file)) problem(`${file} 會原樣複製進公開建置，但不是允許的公開資產`);

// 6. CI：有 paths 篩選的 workflow，改到建置、映像、測試或架構設定都要觸發；兩個 workflow 都跑完整檢查
const glob = pattern => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')}$`);
const triggers = [...new Set([...inputs, ...browser.files, ...runtime.files, ...files.filter(f => f.startsWith('tests/')),
  'package.json', 'package-lock.json', '.dockerignore', 'deploy/factory.Dockerfile', 'deploy/capture.Dockerfile',
  'eslint.config.js', 'tsconfig.json', 'test-demo.cjs', 'tools/architecture.mjs', 'tools/check-boundaries.mjs',
  FREEZE, ...frozenFiles(ROOT).filter(f => !f.startsWith('node_modules/'))])]
  .filter(f => existsSync(join(ROOT, f)));
for (const workflow of ['.github/workflows/deploy.yml', '.github/workflows/images.yml']) {
  const text = read(workflow), block = text.match(/^ {4}paths:\n((?: {6}- .+\n)+)/m);
  const lines = text.split('\n');
  for (const command of CHECKS) {
    const at = lines.findIndex(line => /^ +- run: /.test(line) && line.trim() === `- run: ${command}`);
    if (at < 0) { problem(`${workflow} 沒有跑 ${command}`); continue; }
    const step = lines.slice(at + 1).findIndex(line => !/^ {8,}\S/.test(line));
    const job = lines.slice(0, at).findLastIndex(line => /^ {2}[\w-]+:$/.test(line));
    const end = lines.findIndex((line, i) => i > at && /^ {2}[\w-]+:$/.test(line));
    const jobLines = lines.slice(job, end < 0 ? undefined : end).filter(line => /^ {4}(if|continue-on-error):/.test(line));
    if (jobLines.length || lines.slice(at + 1, at + 1 + step).some(line => /^\s+(if|continue-on-error):/.test(line))
      || /continue-on-error/.test(text)) problem(`${workflow} 的 ${command} 會被略過或失敗也放行（if、continue-on-error）`);
  }
  if (!block) continue;
  const patterns = [...block[1].matchAll(/- '([^']+)'/g)].map(m => glob(m[1]));
  for (const file of [...triggers, workflow]) if (!patterns.some(p => p.test(file))) problem(`改 ${file} 不會觸發 ${workflow}`);
}

// 結果
const count = Object.fromEntries(Object.keys(LAYERS).map(name => [name, sources.filter(f => layersOf(f)[0] === name).length]));
console.log(`原始檔 ${sources.length} 個，分層：${Object.entries(count).map(([k, v]) => `${k} ${v}`).join('、')}`);
console.log(`靜態循環 ${cycles.length} 個；瀏覽器建置用到 ${browser.files.length} 個檔，私有服務用到 ${runtime.files.length} 個檔、套件 ${[...new Set(runtime.packages.map(packageOf))].filter(p => p !== 'node:').join('、') || '無'}`);
console.log(`型別檢查涵蓋 ${typed.length} 個檔（// @ts-check）：\n${typed.map(f => `  ${f}`).join('\n')}`);
if (process.argv.includes('--list')) for (const file of sources) console.log(`${layersOf(file).join('+') || '（無）'}\t${file}`);
if (problems.length) {
  console.error(`\n${problems.length} 個問題：\n${problems.map(p => `  ✗ ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('架構與部署路徑檢查通過');
