// MES Adapter 入口（P3-1，主企劃 8.1、8.2）。前端與 Hermes 都不直接碰 MES，一律經過這裡建立的 Adapter；
// 方法、結果形狀與寫入規則見 contract.js。
//   MES_ADAPTER=mock（預設）：MockMes，資料放 .local/production/mes.sqlite
//   MES_ADAPTER=http：HttpMes，設定讀 mes.config.json（照 mes.config.example.json），憑證讀 auth.tokenEnv 指的環境變數。
//     沒有設定就丟錯，不退回 mock，dev server 啟動時就看得到
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpMes } from './http-mes.js';
import { MockMes } from './mock-mes.js';

export const CONFIG_FILE = 'mes.config.json';

export function createMes(env = process.env, { root = process.cwd(), timeoutMs = 3000 } = {}) {
  const kind = env.MES_ADAPTER || 'mock';
  if (kind === 'mock') {
    const dir = join(root, '.local', 'production');
    mkdirSync(dir, { recursive: true });
    return new MockMes({ path: join(dir, 'mes.sqlite'), timeoutMs });
  }
  if (kind === 'http') return new HttpMes({ timeoutMs, ...httpConfig(join(root, CONFIG_FILE), env) });
  throw new Error(`MES_ADAPTER 只能是 mock 或 http，現在是 ${kind}`);
}

// 回 { baseUrl, token, fields, timeoutMs? }；缺什麼一次列出來
export function httpConfig(file, env) {
  if (!existsSync(file)) throw new Error(`MES_ADAPTER=http 但沒有 ${CONFIG_FILE}，照 mes.config.example.json 建一份`);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const tokenEnv = config.auth?.tokenEnv;
  const missing = [
    !config.baseUrl && 'baseUrl',
    !tokenEnv && 'auth.tokenEnv',
    tokenEnv && !env[tokenEnv] && `環境變數 ${tokenEnv}`,
  ].filter(Boolean);
  if (missing.length) throw new Error(`MES_ADAPTER=http 缺少設定：${missing.join('、')}`);
  return { baseUrl: config.baseUrl, token: env[tokenEnv], fields: config.fields ?? {},
    ...(config.timeoutMs && { timeoutMs: config.timeoutMs }) };
}
