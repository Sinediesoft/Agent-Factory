// @ts-check
// 取像程序的連線端（P7-2，計畫 D5）：用 CDP 接到另一個容器的無畫面瀏覽器，開取像頁（/?capture，src/capture-page.js），
// 給批次快照與哪一道關卡，拿回那台機台的辨識截圖。瀏覽器不碰 API 與資料卷，批次內容由這裡送進頁面。
//
//   open(view) → Promise   換到這一批：套布局、綁相機、每台試拍
//   shoot({ view, operationId, attempt, tick }) → Promise<{ png: Buffer, timing }>   view 是批次帳的 getRun
//   status() → { state: 'connecting' | 'ready' | 'down', error, shots }
// 一次只拍一張，後到的排隊。瀏覽器斷線、當掉或逾時就丟例外並重新連線，不換成別的讀值來源；要不要再拍由呼叫端決定。
export const SHOT_TIMEOUT_MS = 10000; // 容量試驗在約 2 個慢核心時最慢一張 4.2 秒
const LOAD_TIMEOUT_MS = 60000, RETRY_MS = [1000, 2000, 5000, 10000, 30000];
/** @returns {Promise<void>} */
const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

// 一條 CDP 連線。斷線時所有等待中的呼叫都失敗
export async function openCdp(url) {
  const ws = new WebSocket(url), waiting = new Map(), listeners = new Set();
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('連不上取像瀏覽器')); });
  let seq = 0;
  const closed = new Promise(resolve => { ws.onclose = resolve; });
  ws.onerror = null;
  closed.then(() => { for (const { reject } of waiting.values()) reject(new Error('取像瀏覽器斷線')); waiting.clear(); });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) { for (const fn of listeners) fn(message); return; }
    const call = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) call?.reject(new Error(message.error.message)); else call?.resolve(message.result);
  };
  return {
    closed, close: () => ws.close(), on: fn => listeners.add(fn),
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('取像瀏覽器斷線'));
      waiting.set(++seq, { resolve, reject });
      ws.send(JSON.stringify({ id: seq, method, params, sessionId }));
    }),
  };
}

const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(reject, ms, new Error(`${what}逾時（${ms / 1000} 秒）`)); })])
    .finally(() => clearTimeout(timer));
};

// cdp：瀏覽器的除錯位址；page：取像頁的網址
/** @returns {import('../src/contracts/capture.js').Capturer} */
export function createCapture({ cdp, page, log, shotTimeoutMs = SHOT_TIMEOUT_MS }) {
  const stopped = new AbortController(), wanted = new URL(page);
  // 同一台主機的取像頁都算（只有埠號可以不同）：別台主機的服務共用這個瀏覽器時不關它的頁
  const samePage = url => URL.canParse(url) && ['hostname', 'pathname', 'search'].every(k => new URL(url)[k] === wanted[k]);
  let current = null, error = null, shots = 0;
  /** @type {'connecting' | 'ready' | 'down'} */
  let state = 'connecting';
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve();

  async function connect() {
    const res = await fetch(new URL('/json/version', cdp), { signal: AbortSignal.timeout(5000) })
      .catch(() => { throw new Error('連不上取像瀏覽器'); });
    const { webSocketDebuggerUrl } = await res.json();
    const link = await openCdp(webSocketDebuggerUrl);
    let targetId = null;
    try {
      // 上一條連線留下的取像頁先關掉，重連幾次都只有一頁。服務換了埠號（重啟時沒固定埠）留下的也算
      const { targetInfos } = await link.send('Target.getTargets');
      for (const t of targetInfos.filter(t => t.type === 'page' && samePage(t.url)))
        await link.send('Target.closeTarget', { targetId: t.targetId });
      ({ targetId } = await link.send('Target.createTarget', { url: 'about:blank' }));
      const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
      link.on(m => { if (m.method === 'Inspector.targetCrashed' || m.method === 'Target.targetCrashed') link.close(); });
      await link.send('Inspector.enable', {}, sessionId);
      await link.send('Page.enable', {}, sessionId);
      const loaded = /** @type {Promise<void>} */ (new Promise(resolve => link.on(m => { if (m.method === 'Page.loadEventFired') resolve(); })));
      const { errorText } = await link.send('Page.navigate', { url: page }, sessionId);
      if (errorText) throw new Error(`取像頁打不開：${errorText}`);
      // 載入中瀏覽器當掉就不會有 loadEventFired，斷線要馬上知道，不等到逾時
      await within(Promise.race([loaded, link.closed.then(() => { throw new Error('取像瀏覽器斷線'); })]), LOAD_TIMEOUT_MS, '載入取像頁');
      const evaluate = async expression => {
        const out = await link.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (out.exceptionDetails) throw new Error((out.exceptionDetails.exception?.description ?? out.exceptionDetails.text).split('\n')[0]);
        return out.result.value;
      };
      await within(evaluate('window.factoryCapture.ready'), LOAD_TIMEOUT_MS, '載入 3D 模型');
      return { ...link, evaluate };
    } catch (failure) {
      // 這次開到一半的頁面也關掉，不留空白頁、錯誤頁或載不完的取像頁；瀏覽器已經斷了就關不了，也不用關
      if (targetId) await within(link.send('Target.closeTarget', { targetId }), 5000, '關閉取像頁').catch(() => {});
      link.close();
      throw failure;
    }
  }

  const running = (async () => {
    for (let attempt = 0; !stopped.signal.aborted;) {
      try {
        current = await connect();
        if (stopped.signal.aborted) { current.close(); break; }
        state = 'ready'; error = null; attempt = 0;
        log.info('[capture] 取像瀏覽器就緒');
        await current.closed;
        error = '取像瀏覽器斷線';
      } catch (failure) { error = failure.message; }
      current = null;
      if (stopped.signal.aborted) break;
      state = 'down';
      log.warn(`[capture] ${error}，重新連線`);
      await sleep(RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)], stopped.signal);
    }
  })();

  // use(link) 在這一批已經開好的頁面上做；換批次要重套布局、每台試拍一張，比單張久，時限分開算
  /**
   * @template T
   * @param {import('../src/contracts/production.js').BatchView} view @param {(link: any) => T | Promise<T>} use
   * @returns {Promise<T>}
   */
  async function on(view, use) {
    if (!current) throw new Error(`取像程序沒有就緒：${error ?? '連線中'}`);
    const link = current;
    try {
      if (link.runId !== view.run.id) {
        await within(link.evaluate(`window.factoryCapture.open(${JSON.stringify(view)})`), LOAD_TIMEOUT_MS, '取像準備');
        link.runId = view.run.id;
      }
      return await use(link);
    } catch (failure) {
      if (/^取像(準備)?逾時/.test(failure.message)) link.close(); // 頁面卡住：斷線重開，不讓下一張接著等
      throw failure;
    }
  }
  const take = request => on(request.view, async link => {
    /** @type {import('../src/contracts/capture.js').WireShot} 取像頁（capture-page.js）回的 */
    const out = await within(link.evaluate(`window.factoryCapture.shoot(${JSON.stringify(request)})`), shotTimeoutMs, '取像');
    shots++;
    return { png: Buffer.from(out.png, 'base64'), timing: out.timing };
  });
  /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
  const enqueue = work => {
    const job = queue.then(work);
    queue = job.catch(() => {});
    return job;
  };

  return {
    status: () => ({ state, error, shots }),
    open: view => enqueue(() => on(view, () => {})),
    shoot: request => enqueue(() => take(request)),
    async stop() {
      stopped.abort();
      current?.close();
      await running;
    },
  };
}
