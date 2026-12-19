import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { hermesServerPlugin } from './src/hermes-server.js';
import { productionServerPlugin } from './src/production-server.js';
export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/Agent-Factory/' : '/',
  plugins: [hermesServerPlugin(), productionServerPlugin()],
  build: { rollupOptions: { input: {
    index: resolve(import.meta.dirname, 'index.html'),
    app: resolve(import.meta.dirname, 'app.html'),
    proposal: resolve(import.meta.dirname, 'factory-agent-proposal.html'),
  } } },
}));
