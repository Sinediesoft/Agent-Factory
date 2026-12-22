import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { evidenceServerPlugin } from './src/evidence-server.js';
import { hermesServerPlugin, productionServerPlugin, visionServerPlugin } from './src/dev-server.js';
// 三種模式（P7-2）：npm run dev 是 Mac 開發；npm run build 給 GitHub Pages，在子路徑底下；
// npm run build:private 給私有服務（server/index.js），放根路徑，輸出到 dist-private/
export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/Agent-Factory/' : '/',
  plugins: [productionServerPlugin(), hermesServerPlugin(), visionServerPlugin(), evidenceServerPlugin()],
  build: { outDir: mode === 'private' ? 'dist-private' : 'dist', rollupOptions: { input: {
    index: resolve(import.meta.dirname, 'index.html'),
    studio: resolve(import.meta.dirname, 'studio.html'),
    app: resolve(import.meta.dirname, 'app.html'),
    proposal: resolve(import.meta.dirname, 'factory-agent-proposal.html'),
  } } },
}));
