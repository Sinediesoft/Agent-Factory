import { defineConfig } from 'vite';
import { resolve } from 'node:path';
export default defineConfig(({ mode }) => ({
  base: mode === 'production' ? '/Agent-Factory/' : '/',
  build: { rollupOptions: { input: {
    index: resolve(import.meta.dirname, 'index.html'),
    app: resolve(import.meta.dirname, 'app.html'),
    proposal: resolve(import.meta.dirname, 'factory-agent-proposal.html'),
  } } },
}));
