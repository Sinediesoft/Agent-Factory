// 私有服務的設定（P7-2）。只讀環境變數，不合格就丟錯，一次列出全部問題；訊息不帶密鑰內容。
//   FACTORY_HOST                 tailnet 網域（Serve 的 HTTPS 主機名）
//   FACTORY_OPERATORS            准許的 Tailscale 登入帳號，逗號分隔
//   FACTORY_DATA                 專用卷：兩個 SQLite 與截圖
//   FACTORY_DIST                 前端建置檔（npm run build:private），預設 dist-private/
//   FACTORY_VERSION              這個映像的版本（commit），記進資料卷的 versions.json
//   PORT                         預設 8080，只聽 loopback
//   HERMES_FACTORY_URL、HERMES_FACTORY_SECRET_FILE   兩個都沒設就停用 Hermes，其他功能照常
//   FACTORY_CAPTURE_CDP          取像瀏覽器的位址（http://127.0.0.1:9222），沒設就不開取像程序
//   HERMES_FACTORY_SYNC_ENABLED  履歷同步，預設關；開啟時要有自己的 HERMES_FACTORY_SOURCE，不能用 mac
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { syncConfig } from '../src/hermes-sync.js';

const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const loopback = url => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
const urlOf = text => { try { return new URL(text); } catch { return null; } };
const origin = url => url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;

export function readConfig(env) {
  const problems = [], host = (env.FACTORY_HOST ?? '').toLowerCase();
  const operators = (env.FACTORY_OPERATORS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!HOSTNAME.test(host)) problems.push('FACTORY_HOST 要是 tailnet 主機名');
  if (!operators.length) problems.push('FACTORY_OPERATORS 至少要有一個帳號');
  if (!env.FACTORY_DATA) problems.push('缺少 FACTORY_DATA');
  const port = Number(env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('PORT 不是有效的埠');
  if ((env.MES_ADAPTER || 'mock') !== 'mock') problems.push('MES_ADAPTER 只能是 mock');

  // 上游固定成一台主機。明文 HTTP 只准連本機的假上游
  const hermes = { url: env.HERMES_FACTORY_URL || null, secret: null }, file = env.HERMES_FACTORY_SECRET_FILE;
  if (env.HERMES_FACTORY_SECRET) problems.push('密鑰要用 HERMES_FACTORY_SECRET_FILE 掛檔案，不能放環境變數');
  if (Boolean(hermes.url) !== Boolean(file)) problems.push('HERMES_FACTORY_URL 與 HERMES_FACTORY_SECRET_FILE 要一起設');
  if (hermes.url) {
    const url = urlOf(hermes.url);
    if (!url || !origin(url) || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url))))
      problems.push('HERMES_FACTORY_URL 要是沒有路徑的 https 網址');
  }
  if (file) {
    try { hermes.secret = readFileSync(file, 'utf8').trim(); } catch (error) { problems.push(`讀不到 HERMES_FACTORY_SECRET_FILE（${error.code}）`); }
    if (hermes.secret === '') problems.push('HERMES_FACTORY_SECRET_FILE 是空的');
  }

  const cdp = env.FACTORY_CAPTURE_CDP || null;
  if (cdp) {
    const url = urlOf(cdp);
    if (!url || url.protocol !== 'http:' || !origin(url) || !loopback(url)) problems.push('FACTORY_CAPTURE_CDP 只能是本機的 http 位址');
  }

  const services = { MES_ADAPTER: 'mock', HERMES_FACTORY_URL: hermes.url ?? undefined, HERMES_FACTORY_SECRET: hermes.secret ?? undefined,
    HERMES_FACTORY_SYNC_ENABLED: env.HERMES_FACTORY_SYNC_ENABLED, HERMES_FACTORY_SYNC_HISTORY: env.HERMES_FACTORY_SYNC_HISTORY,
    HERMES_FACTORY_SOURCE: env.HERMES_FACTORY_SOURCE || 'unset' };
  const sync = syncConfig(services);
  if (sync.enabled && !sync.ok) problems.push(`履歷同步：${sync.problem}`);
  if (sync.enabled && (!env.HERMES_FACTORY_SOURCE || /^mac/i.test(env.HERMES_FACTORY_SOURCE)))
    problems.push('開啟履歷同步要設自己的 HERMES_FACTORY_SOURCE，不能沿用 mac');

  if (problems.length) throw new Error(`設定不合格：${problems.join('；')}`);
  return { host, operators, port, data: resolve(env.FACTORY_DATA), dist: resolve(env.FACTORY_DIST ?? resolve(import.meta.dirname, '../dist-private')),
    hermes, cdp, services, version: env.FACTORY_VERSION || 'dev' };
}
