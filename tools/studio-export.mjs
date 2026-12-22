// Portable local review version. Uses the same entry, with assets inlined and no development middleware.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { build } from 'vite';

const file = path => readFile(path, 'utf8');
const data = async (path, mime) => 'data:' + mime + ';base64,' + (await readFile(path)).toString('base64');
const icons = {};
for (const name of ['cnc', 'edm', 'wire', 'grind', 'cmm', 'robot']) {
  icons[name] = await data(name === 'wire' ? 'public/wire-01-icon.webp' : 'public/module-icons/' + name + '.webp', 'image/webp');
}
const [result] = await build({
  configFile: false, envFile: false, publicDir: false,
  define: { __STUDIO_ICONS__: JSON.stringify(icons) },
  build: { write: false, lib: { entry: 'src/studio/studio.js', name: 'FactoryStudio', formats: ['iife'] } },
});
const css = (await file('src/studio/studio.css')).replace('/fonts/barlow-condensed-bold-latin.woff2',
  await data('public/fonts/barlow-condensed-bold-latin.woff2', 'font/woff2'));
const code = result.output.find(f => f.type === 'chunk').code.replaceAll('</script>', '<\\/script>');
const license = await file('public/fonts/Barlow-OFL.txt');
const html = (await file('studio.html'))
  .replace(/<link rel="stylesheet".*?>/, () => `<!-- ${license} -->\n<style>${css}</style>`)
  .replace(/<script type="module".*?><\/script>/, () => `<script>${code}</script>`);
await mkdir('.local/studio', { recursive: true });
await writeFile('.local/studio/Agent-Factory.html', html);
console.log('.local/studio/Agent-Factory.html');
