import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { evidenceServerPlugin } from './src/evidence-server.js';
import { hermesServerPlugin } from './src/hermes-server.js';
import { productionServerPlugin } from './src/production-server.js';
import { visionServerPlugin } from './src/vision-server.js';
export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/Agent-Factory/' : '/',
  plugins: [hermesServerPlugin(), productionServerPlugin(), visionServerPlugin(), evidenceServerPlugin()],
  build: { rollupOptions: { input: {
    index: resolve(import.meta.dirname, 'index.html'),
    studio: resolve(import.meta.dirname, 'studio.html'),
    app: resolve(import.meta.dirname, 'app.html'),
    proposal: resolve(import.meta.dirname, 'factory-agent-proposal.html'),
  } } },
}));
