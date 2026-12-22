// 請 Hermes 分析（P5-4，P5 計畫 4.3）：停線面板與看板的異常列按下去，點擊當下固定分析目標，
// 這批優先補送到履歷副本（伺服器最多等 3 秒），再用唯讀的 production_analysis 模式送給 Hermes。
// 之後復線、換單、切草稿都不改目標；沒送出（Hermes 忙、對話不通）就留著目標給「重試」。
// 上半是純函式（測得到），下半 createAnalysis 是控制器，畫面由停線面板、看板與 Hermes 面板各自畫。
import { STOP_TEXT } from './production-bar.js';

const RESULT_TEXT = { match: '一致', mismatch: '錯件', unreadable: '讀不到', low_confidence: '低信心' };
const ACTION_TEXT = { replace: '換件', release: '人工放行', retry_mes: '重試 MES', reread: '重新辨識' };

// 一筆事件在異常列與分析訊息裡的名字。只用代碼與識別欄位，不放讀值與備註（外來文字不拼進要 Hermes 做的事）
function eventLabel(e) {
  if (e.type === 'recognition.completed') return `辨識${RESULT_TEXT[e.result] ?? e.result}（第 ${e.attempt} 次）`;
  if (e.type === 'interlock.raised') return `停線（${STOP_TEXT[e.reason] ?? e.reason}）`;
  if (e.type === 'intervention.recorded') return `處置 ${ACTION_TEXT[e.action] ?? e.action}`;
  if (e.type === 'schedule.revised') return `改排第 ${e.revision} 版${e.piece ? `，隔離 ${e.piece}` : ''}`;
  return e.type;
}

// 事件在哪一站、哪一件：事件自己有就用，沒有就從各版派工找那一道工序；停線可以沒有工序，不猜站點
function placeOf(view, e) {
  const op = e.operation_id && view.run.revisions.toReversed().flatMap(r => r.operations).find(o => o.id === e.operation_id);
  return { operation_id: e.operation_id ?? null, piece: e.piece ?? e.expected_piece ?? op?.piece ?? null,
    station: e.station ?? op?.station ?? null, step: e.step ?? op?.step ?? null };
}

// 看板的異常列：非一致的辨識、停線、人做的處置、改排（新的在前）。每列可以請 Hermes 分析
export function exceptionRows(view) {
  return view.events.filter(e => (e.type === 'recognition.completed' && e.result !== 'match')
    || e.type === 'interlock.raised' || e.type === 'schedule.revised'
    || (e.type === 'intervention.recorded' && e.operator))
    .map(e => ({ seq: e.seq, tick: e.sim_tick, label: eventLabel(e), ...placeOf(view, e), operator: e.operator ?? null }))
    .reverse();
}

// 停線面板的焦點：這次停線的那一筆
export const stopFocus = view => view.events.findLast(e => e.type === 'interlock.raised')?.seq ?? null;

// 點擊當下從批次帳固定的焦點。view 是批次帳 GET /runs/{id}。回 { ok: true, focus, label } 或 { ok: false, reason }
export function focusOf(view, seq) {
  const e = view.events.find(x => x.seq === seq);
  if (!e) return { ok: false, reason: `批次帳沒有第 ${seq} 筆` };
  const place = placeOf(view, e);
  const focus = { production_run_id: view.run.id, order_id: view.run.orderId, schedule_revision: e.schedule_revision,
    local_seq: view.state.seq, focus_seq: seq, event_id: e.event_id,
    ...(place.operation_id && { operation_id: place.operation_id }), ...(place.piece && { piece: place.piece }) };
  return { ok: true, focus, label: { event: eventLabel(e), station: place.station, step: place.step } };
}

// 焦點加上來源與 UID 成為分析目標。hermes 是 /production/status 或 /production/sync 回的 hermes。
// 回 { ok: true, target } 或 { ok: false, reason }。target 的欄位對應 Mail-Agent routes.Target
export function bindTarget(focus, hermes) {
  if (!hermes?.configured) return { ok: false, reason: syncProblem(hermes) };
  if (hermes.production_run_id !== focus.production_run_id) return { ok: false, reason: '同步狀態不是這一批的' };
  if (!hermes.included || !hermes.run_uid) return { ok: false, reason: '這一批不在履歷同步範圍（啟用同步前建的批次要另外納入）' };
  return { ok: true, target: { source: hermes.source, run_uid: hermes.run_uid, ...focus } };
}

// 副本有本機沒有的事件：Agent 不知道這批在本機被封鎖，送出去會把副本多的部分當成事實（契約第 1 節）
const REMOTE_AHEAD = '副本比本機新（本機可能還原過），這批停止同步與分析，核帳後再恢復';

const syncProblem = hermes => !hermes ? '還沒讀到履歷同步狀態'
  : !hermes.enabled ? '履歷同步沒有開（HERMES_FACTORY_SYNC_ENABLED）'
  : `履歷同步設定不齊：${hermes.problem ?? '原因不明'}`;

// 送給 Hermes 的問題：目標的識別欄位與事件名稱，不含讀值、備註與操作人輸入的文字。
// 要列的項目逐一寫明：P5-live 只說「當時發生什麼」時，Hermes 兩次都漏掉微碼全文、信心值與由誰處置
export function analysisMessage(target, label) {
  const where = [target.piece && `工件 ${target.piece}`, label.station && `${label.station}${label.step ? ` ${label.step}` : ''}`,
    target.operation_id && `工序 ${target.operation_id}`].filter(Boolean).join(' · ');
  return `請分析批次 ${target.production_run_id}（訂單 ${target.order_id}，第 ${target.schedule_revision} 版派工）第 ${target.focus_seq} 筆：`
    + `${label.event}${where ? ` · ${where}` : ''}。點擊時本機到第 ${target.local_seq} 筆。\n`
    + '請先用履歷工具查證，分開說明當時發生什麼與之後的處置，並說明副本能確認到哪一筆。\n'
    + '當時有辨識異常時，逐項列出站點、工序、預期工件、實讀工件、微碼全文，以及微碼與字元各自的信心值；副本查不到的項目寫查不到。\n'
    + '最後寫明停線的處置與恢復都由本機操作員在畫面上執行。';
}

const clock = iso => iso ? new Date(iso).toLocaleTimeString('zh-TW', { hour12: false }) : '—';

// 履歷副本的狀態給人看的一行與等級（看板、Hermes 面板共用）。hermes 是 /production/status 的 hermes，null 是還沒讀到。
// level：off 沒開或沒設定、ok 追上、warn 落後或無法確認、down 衝突或連線故障。只描述本機知道的事，遠端的判斷在 Agent 的工具
export function replicaLine(hermes) {
  if (!hermes) return { level: 'off', text: '履歷副本：還沒讀到同步狀態' };
  if (!hermes.configured) return { level: 'off', text: `履歷副本：${hermes.enabled ? `設定不齊（${hermes.problem}）` : '同步沒有開'}` };
  if (!hermes.production_run_id) return { level: hermes.paused || hermes.connection_error ? 'down' : 'ok',
    text: `履歷副本：同步中 · 來源 ${hermes.source}${hermes.paused ? ` · 已暫停（${hermes.paused}）` : ''}` };
  if (!hermes.included) return { level: 'off', text: `履歷副本：${hermes.production_run_id} 不在同步範圍` };
  const times = `最後推進 ${clock(hermes.last_progress_at)} · 聯絡 ${clock(hermes.last_contact_at)}`;
  const trouble = hermes.paused ? ` · 連線暫停（${hermes.paused}）` : hermes.error && hermes.state !== 'conflict' ? ` · 上次送出失敗（${hermes.error}）` : '';
  const text = {
    conflict: `副本衝突（${hermes.blocked ?? hermes.error}），最後可信第 ${hermes.synced_seq} 筆，這批停止推論`,
    behind: `副本至少落後 ${hermes.behind_by} 筆（本機 ${hermes.local_seq}、副本 ${hermes.synced_seq}）`,
    unknown: `無法確認副本是否最新，最後已知到第 ${hermes.synced_seq} 筆`,
    caught_up: `副本已追上第 ${hermes.synced_seq} 筆`,
  }[hermes.state] ?? `副本狀態 ${hermes.state}`;
  const level = hermes.state === 'conflict' || hermes.paused ? 'down' : hermes.state === 'caught_up' && !trouble ? 'ok' : 'warn';
  return { level, text: `${text} · ${times}${trouble}` };
}

// session：hermes-session.js。sync(body) → POST /production/sync 的回覆（{ ok, code?, hermes? }，連不上是 status 0）。
// statusOf(runId) → 看板最近讀到的 hermes 狀態（沒讀過是 undefined）。onChange：目前的分析工作變了
// current()：看板最近讀到的同步狀態（任一批），自由提問用它的 remote_ahead_runs
export function createAnalysis({ session, sync, statusOf = () => undefined, current = () => undefined, onChange = () => {} }) {
  // { focus, label, target?, phase: 'syncing' | 'sent' | 'unsent', reason?, replica?, request? }
  // focus 在點擊時固定；target 是補送回覆帶回來源與 UID 後綁好的，重試沿用
  let job = null;

  const busy = () => session.active() || Boolean(session.state.outbox && !session.state.outbox.failed);

  // 按鈕現在能不能按：null 可以，否則是停用的原因。view 是要分析的那一批（重試時是 null）
  function block(view) {
    if (!['online', 'reconnecting'].includes(session.link.status)) return `Hermes 連不上：${session.link.text}`;
    if (job?.phase === 'syncing') return '正在補送上一個分析目標';
    if (busy()) return 'Hermes 還在處理上一個請求';
    const hermes = view && statusOf(view.run.id);
    if (hermes && !hermes.configured) return syncProblem(hermes);
    if (hermes && hermes.production_run_id === view.run.id && hermes.included === false) return '這一批不在履歷同步範圍';
    if (hermes && hermes.production_run_id === view.run.id && hermes.remote_ahead) return REMOTE_AHEAD;
    return null;
  }

  const unsent = (current, reason) => { Object.assign(current, { phase: 'unsent', reason }); onChange(); };

  // 這批優先補送（伺服器最多等 3 秒），等不到也照送，副本落後由畫面與工具標示
  async function run(current) {
    const { focus } = current;
    const reply = await sync({ production_run_id: focus.production_run_id, target_seq: focus.local_seq,
      ...(current.target && { run_uid: current.target.run_uid }) });
    if (job !== current) return;
    if (!reply.hermes) return unsent(current, `補送失敗（${reply.message ?? reply.code}），沒有送出`);
    current.replica = reply.hermes;
    if (reply.hermes.remote_ahead) return unsent(current, `${REMOTE_AHEAD}，沒有送出`);
    if (!current.target) {
      const bound = bindTarget(focus, reply.hermes);
      if (!bound.ok) return unsent(current, `${bound.reason}，沒有送出`);
      current.target = bound.target;
    }
    const request = session.send(analysisMessage(current.target, current.label), { production: current.target, replica: current.replica });
    if (!request) return unsent(current, busy() ? 'Hermes 還在處理上一個請求，沒有送出' : 'Hermes 連不上，沒有送出');
    Object.assign(current, { phase: 'sent', request });
    onChange();
  }

  function start(current) {
    job = Object.assign(current, { phase: 'syncing', reason: undefined });
    onChange();
    run(current);
    return current;
  }

  return {
    get job() { return job; },
    block,
    // 面板的自由履歷查詢沒有目標，問的可能就是那一批：有批次遠端超前時整個停用
    freeBlock() {
      const ahead = current()?.remote_ahead_runs;
      return ahead?.length ? `${ahead.join('、')}：${REMOTE_AHEAD}` : null;
    },
    // 點擊：固定焦點、補送、送出。按鈕不能按時回 { phase: 'unsent', reason }，不送任何東西
    ask(view, seq) {
      const why = block(view);
      if (why) return { phase: 'unsent', reason: why };
      const made = focusOf(view, seq);
      if (!made.ok) { job = { phase: 'unsent', reason: made.reason }; onChange(); return job; }
      return start({ focus: made.focus, label: made.label });
    },
    // 沒送出的目標原樣再試一次（同一份焦點與目標，不重讀批次帳）
    retry() {
      if (job?.phase !== 'unsent' || !job.focus || block(null)) return null;
      return start(job);
    },
    dismiss() { if (job?.phase !== 'syncing') { job = null; onChange(); } },
  };
}
