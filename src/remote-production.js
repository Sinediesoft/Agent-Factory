// 跟隨伺服器批次的畫面（P7-3）：跟 createProductionDriver 同一組介面，給 app.js、生產列與停線面板用，但不推進、不送事件。
//   私有服務：伺服器推進（server/runner.js）。這裡每 250 ms 問一次 live，版本變了才讀整批；
//     兩次之間照倍率推算時鐘，最多走到下一道還沒過的關卡，跟伺服器同一條規則
//   開發版的唯讀分頁：批次由握有控制權的分頁推進，時鐘停在最後一筆入帳的關卡
// 開始與停線處置是送到 /production/commands 的指令，要有控制權。回看（跳時、播放）只動這個分頁的時鐘。
import { PlaybackClock } from './playback.js';
import { FINAL, LIVE, gateStatuses } from './production-driver.js';
import { dispositions, nextAction } from './production-run.js';

export const POLL_MS = 250;
const DRIFT_MS = 1000; // 推算比伺服器快超過這麼久就拉回來

export const READ_ONLY = '這個分頁是唯讀，要先按「接手控制」';

export function createRemoteProduction({ api, control, onChange = () => {}, pollMs = POLL_MS }) {
  let batch = null, live = null, version = null, history = [], clock = new PlaybackClock(0);
  let commandError = null, sending = 0, polling = null, again = false;
  let checked = false; // 問到伺服器的最新批次了沒（查不到不能建批：可能已經有這一批）
  const changed = () => onChange();
  const status = () => batch?.state.status ?? null;
  const readOnly = () => control.held ? null : READ_ONLY;
  const durationOf = view => view.run.revisions.find(r => r.revision === view.state.revision).durationTicks;
  const limit = () => nextAction(batch.run, batch.state)?.tick ?? clock.durationTicks;

  function follow(tick) {
    const { lastReal, playing } = clock;
    clock.seek(tick);
    if (playing) clock.lastReal = lastReal;
  }

  async function load(id) {
    const reply = await api.get(id);
    if (!reply.ok) return false;
    const { run, events, transactions, state } = reply, before = batch;
    batch = { run, events, transactions, state };
    const fresh = before?.run.id !== run.id, moved = fresh || before.state.status !== state.status;
    if (fresh || clock.durationTicks !== durationOf(batch)) {
      const tick = fresh ? 0 : clock.tick;
      clock = Object.assign(new PlaybackClock(durationOf(batch)), { rate: clock.rate });
      clock.seek(tick);
    }
    if (fresh && FINAL.has(state.status)) clock.seek(clock.durationTicks);
    if (moved) {
      if (state.status !== 'running') clock.pause();
      const list = await api.list();
      if (list.ok) history = list.runs;
    }
    return true;
  }

  async function once() {
    const reply = await api.live();
    if (!reply.ok) {
      const lost = `連不上生產服務：${reply.message ?? reply.code}`;
      if (live?.offline !== lost) { live = { ...live, offline: lost }; clock.pause(); changed(); }
      return;
    }
    const before = JSON.stringify([live?.wait, live?.error, live?.busy, live?.cameras, live?.rate, live?.offline]);
    control.observe(reply.control);
    live = reply;
    checked = true;
    let dirty = false;
    if (reply.version !== version) {
      if (reply.run_id === null) { batch = null; version = reply.version; dirty = true; }
      else if (await load(reply.run_id)) { version = reply.version; dirty = true; }
    }
    if (batch && !FINAL.has(status())) {
      if (reply.driving) clock.rate = reply.rate;
      // 批次內容比時鐘晚一步讀到，可能又入帳了一筆：時鐘至少要到那一筆，不然 3D 會落後看板
      const tick = Math.max(batch.state.tick, reply.driving && reply.run_id === batch.run.id ? reply.tick : 0);
      if (status() !== 'running') { clock.pause(); follow(tick); }
      else {
        if (reply.driving && !clock.playing) clock.play();
        const ahead = (clock.tick - tick) / 10 / clock.rate * 1000; // 比伺服器快幾毫秒
        if (ahead < 0 || ahead > DRIFT_MS) follow(tick);
      }
    }
    if (dirty || before !== JSON.stringify([live.wait, live.error, live.busy, live.cameras, live.rate, live.offline])) changed();
  }
  // 同時只有一個輪詢；進行中又要求時，做完再問一次，拿到的一定是要求之後的狀態
  function poll() {
    if (polling) { again = true; return polling; }
    polling = (async () => {
      do { again = false; await once(); } while (again);
    })().catch(error => { commandError = error.message; changed(); }).finally(() => { polling = null; });
    return polling;
  }

  async function command(action, body = {}) {
    if (readOnly()) { commandError = readOnly(); return changed(); }
    sending++; commandError = null; changed();
    const reply = await api.command(action, { run_id: batch?.run.id, ...body });
    if (!reply.ok) commandError = reply.code === 'offline' ? '連不上生產服務，不確定指令有沒有送到，請看批次狀態' : reply.message ?? reply.code;
    await poll();
    sending--; changed();
  }

  return {
    get batch() { return batch; },
    get history() { return history; },
    get checked() { return checked; },
    get wait() { return live?.wait ?? null; },
    get error() { return commandError ?? live?.offline ?? live?.error ?? null; },
    get clock() { return clock; },
    get busy() { return sending > 0 || Boolean(live?.busy && status() !== 'running'); },
    get cameras() { return live?.cameras ?? null; },
    get isolation() { return live?.isolation ?? null; },
    get readOnly() { return readOnly(); },
    // 伺服器目前的倍率；沒有伺服器推進時是 null
    get rate() { return live?.driving && LIVE.has(status()) ? live.rate : null; },
    status,
    producible: () => !readOnly() && Boolean(live?.driving) && status() === 'ready' && batch.state.published >= 1
      && live.cameras?.runId === batch.run.id && live.cameras.ready === true,
    locked: () => LIVE.has(status()),
    applyBlock: () => readOnly() ?? (status() === 'running' ? `正式批次 ${batch.run.id} 生產中，完成或終止後才能套用`
      : status() === 'stopped' ? `正式批次 ${batch.run.id} 停線中，恢復完成或終止後才能套用` : null),
    async restore() {
      await poll();
      const timer = setInterval(poll, pollMs);
      timer.unref?.();
      // 背景分頁的計時器會被瀏覽器放慢，切回前景馬上問一次
      globalThis.document?.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    },
    poll,
    async verify(input) {
      const reply = await api.verify(input);
      if (reply.ok) return null;
      return reply.code === 'offline' ? '連不上生產服務，方案還沒核對，請稍後再按一次' : reply.message ?? reply.code;
    },
    async create(input) {
      if (readOnly()) { commandError = readOnly(); changed(); return null; }
      sending++; commandError = null; changed();
      const reply = await api.create(input);
      if (!reply.ok) commandError = `建立批次失敗：${reply.message ?? reply.code}`;
      await poll();
      sending--; changed();
      return reply.ok ? reply.run : null;
    },
    start: () => command('start'),
    advance(realNow) {
      if (!batch) return 0;
      if (status() === 'running') {
        if (clock.playing) clock.advance(realNow);
        const gate = limit();
        if (clock.tick > gate) { clock.seek(gate); clock.lastReal = realNow; }
      } else if (FINAL.has(status())) clock.advance(realNow);
      return clock.tick;
    },
    gates: tick => batch ? gateStatuses(batch.run, batch.state, tick) : {},
    dispositions: form => batch ? dispositions(batch.run, batch.state, form) : null,
    reread: operator => command('reread', { operator }),
    replace: operator => command('replace', { operator }),
    release: (operator, note) => command('release', { operator, note }),
    retryMes: operator => command('retry_mes', { operator }),
    isolate: operator => command('isolate', { operator }),
    resume: operator => command('resume', { operator }),
    terminate: (reason, { operator, note } = {}) => command('terminate', { operator, note }),
    // 生產中改的是伺服器的倍率；其他時候先記著，回看用自己的
    setRate(value) {
      clock.rate = value;
      if (live?.driving && !readOnly() && !FINAL.has(status())) api.command('rate', { rate: value }).then(poll);
    },
    seek(tick) { if (FINAL.has(status())) clock.seek(tick); },
    play() { if (FINAL.has(status())) { if (clock.tick >= clock.durationTicks) clock.seek(0); clock.play(); } },
    pause() { if (FINAL.has(status())) clock.pause(); },
    injectStale: async () => ({ ok: false, error: READ_ONLY }),
  };
}
