// Mac 開發模式的 Vite 外掛（P7-2 從各服務拆出）：dev server 啟動時開服務、掛路由，關閉時收尾。
// 路由與初始化在 hermes-server.js、production-server.js、vision-server.js，私有服務（server/index.js）用同一份。
// 資料放 .local/production/（不進 git）。匯出用的 /evidence/* 只有這裡有（evidence-server.js）。
import { join } from 'node:path';
import { loadEnv } from 'vite';
import { hermesProxy } from './hermes-server.js';
import { openProduction, productionRoutes } from './production-server.js';
import { openVision, visionRoutes } from './vision-server.js';

const dataDir = server => join(server.config.root, '.local', 'production');

export function hermesServerPlugin() {
  return { name: 'agent-factory-hermes', configureServer(server) {
    const env = loadEnv(server.config.mode, server.config.envDir, 'HERMES_FACTORY_');
    server.middlewares.use(hermesProxy({ url: env.HERMES_FACTORY_URL, secret: env.HERMES_FACTORY_SECRET }));
  } };
}

// api.ledger 給 Vision 與 /evidence 讀批次快照
export function productionServerPlugin() {
  let production = null;
  return { name: 'agent-factory-production', api: { get ledger() { return production.ledger; } }, configureServer(server) {
    const env = { ...process.env, ...loadEnv(server.config.mode, server.config.envDir, ['MES_', 'HERMES_FACTORY_']) };
    production = openProduction({ dir: dataDir(server), root: server.config.root, env, log: server.config.logger });
    server.middlewares.use(productionRoutes(production.ledger, production.sync));
    server.httpServer?.once('close', () => production.close());
  } };
}

export function visionServerPlugin() {
  return { name: 'agent-factory-vision', configureServer(server) {
    const production = server.config.plugins.find(p => p.name === 'agent-factory-production');
    server.middlewares.use(visionRoutes(openVision({ dir: join(dataDir(server), 'captures'),
      ledger: () => production.api.ledger, log: server.config.logger })));
  } };
}
