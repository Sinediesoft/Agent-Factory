// @ts-check
// 套用草稿的四步（P8-1B）。app.js 的套用按鈕與「建立批次／再生產一批」都走這裡；三單展示的狀態仍在 changeover.js。
//
//   1. 準備  批次狀態與三單展示允許套用，applyDraft 只算這一次，定下要送的請求和當下的條件（ApplyTerms）
//   2. 核對  有生產服務時請伺服器重算（plan-approval.js 的 verifyPlan），不寫入
//   3. 複核  送出前再看一次：草稿、情境、控制權和準備時相同，批次狀態與展示仍允許套用
//   4. 提交  換正式布局（appliedAt 記這一刻）、通知展示，再用核對過的同一份請求建批
//
// 伺服器另外自己重算：建批前（替換就緒批次之前）先核對，寫入的交易裡再核對一次。
// 同一份請求在收到它建的批次前不換：雙擊、回覆遺失後再按，送的是同一個 approval.id 與相同內容，伺服器只建一批。
// 收到後（或帳上看到它建的批次已經結束）才清掉，之後「再生產一批」配新號。請求只記在這個分頁：
// 重新整理後先查帳，查不到不套用也不建批（跨重整保存另案評估）。核對中不建批。
import { batchInput } from '../plan-approval.js';
import { applyDraft, runLayout } from '../plan-state.js';
import { FINAL, operationsOf } from '../production-run.js';
import { presetScenario } from '../scenario-readings.js';

/**
 * 準備時的條件，提交前要都沒變。草稿另外比 PlanState 本身：每次改動、捨棄或換單都換一份新的物件
 * @typedef {object} ApplyTerms
 * @property {string} scenario 下一批用的情境名稱（scenario-readings.js 的 PRESETS）
 * @property {number | null} lease 這個分頁握有的控制權編號；沒有控制權（靜態版、測試）是 null
 */

/** @typedef {import('../contracts/production.js').Run} Run */
/** @typedef {import('../contracts/production.js').BatchInput} BatchInput */
/** @typedef {any} PlanState plan-state.js 的 PlanState，還沒納入 src/contracts/ */

/**
 * 生產服務端（production-driver.js 或 remote-production.js）這裡用到的部分
 * @typedef {object} ApplyProduction
 * @property {() => string | null} applyBlock 批次生產中或停線時的原因
 * @property {boolean} checked 開頁後已經查到帳上現有的批次
 * @property {import('../contracts/production.js').BatchView | null} batch 目前批次
 * @property {() => string | null} status 目前批次的狀態
 * @property {string | null} error
 * @property {(body: BatchInput) => Promise<string | null>} verify 伺服器重算，回不能套用的原因
 * @property {(body: BatchInput, options: { autoStart: boolean, onOpen: (run: Run) => void }) => Promise<Run | null>} create
 */

/**
 * 三單展示（changeover.js 的 createShowcase）這裡用到的部分
 * @typedef {object} ApplyShowcase
 * @property {() => string | null} applyBlock
 * @property {(before: object, after: object, stats: object) => void} applied
 * @property {(runId: string, orderId: string) => void} bound
 * @property {{ phase: string } | null} state
 * @property {(reason: string) => void} pause
 */

/**
 * 準備的結果：擋下或不可行有 problems，否則 out 是 applyDraft 的結果（plan 與 result）
 * @typedef {{ plan: PlanState, out?: ReturnType<typeof applyDraft>, problems?: string[] }} Prepared
 */

/**
 * @typedef {object} ApplyOptions
 * @property {ApplyProduction | null} [production]
 * @property {ApplyShowcase | null} [showcase]
 * @property {() => Date} [now]
 * @property {typeof runLayout} [simulate] applyDraft 的試算，測試用它數次數
 * @property {(out: object) => void} [commit] 換掉呼叫端的 plan
 */

export const UNCHECKED = '還沒確認帳上現有的批次：連上生產服務、重新整理後再套用或建批';
export const VERIFYING = '正在核對方案，核對完再建批';

// 生產服務這邊能不能寫：批次生產中或停線、開頁後還沒查到帳（不知道是不是已經有這一批）
const serviceBlock = production => production ? production.applyBlock() ?? (production.checked ? null : UNCHECKED) : null;
const blockOf = (production, showcase) => serviceBlock(production) ?? showcase?.applyBlock() ?? null;

/**
 * 1. 準備。擋下或試算不可行回 { plan, problems }，否則回 { plan, out }（out 是 applyDraft 的結果）。
 * simulate 是 applyDraft 的試算（plan-state.js 的 runLayout），測試用它數次數
 * @param {PlanState} plan
 * @param {ApplyOptions} [options]
 * @returns {Prepared}
 */
export function prepareApply(plan, { production = null, showcase = null, now = () => new Date(), simulate = runLayout } = {}) {
  const blocked = blockOf(production, showcase);
  if (blocked) return { plan, problems: [blocked] };
  const out = applyDraft(plan, { now: now(), run: simulate });
  return out.problems ? { plan, problems: out.problems } : { plan, out };
}

/**
 * 4. 提交。批次狀態與展示再擋一次（同步，和換布局之間不會插進別的事）。正式布局的 appliedAt 記提交這一刻。
 * commit(out) 換掉呼叫端的 plan；回提交的 { plan, result } 或 { plan, problems }
 * @param {Prepared} prepared
 * @param {ApplyOptions} [options]
 * @returns {{ plan: PlanState, result?: ReturnType<typeof runLayout>, problems?: string[] }}
 */
export function commitApply({ plan, out }, { production = null, showcase = null, commit = () => {}, now = () => new Date() } = {}) {
  const blocked = blockOf(production, showcase);
  if (blocked) return { plan, problems: [blocked] };
  const done = { ...out, plan: { ...out.plan, applied: { ...out.plan.applied, appliedAt: now().toISOString() } } };
  commit(done);
  showcase?.applied(plan.applied, done.plan.applied, done.result.run.stats);
  return done;
}

// 不經伺服器核對的套用：準備完直接提交（靜態版沒有生產服務）
/** @param {PlanState} plan @param {ApplyOptions} [options] */
export function applyPlan(plan, options = {}) {
  const prepared = prepareApply(plan, options);
  return prepared.problems ? prepared : commitApply(prepared, options);
}

/**
 * host（app.js 實作）
 *   plan()      目前的 PlanState
 *   terms()     目前的 ApplyTerms
 *   showcase    三單展示（changeover.js 的 createShowcase），沒有是 null
 *   commit(out) 套用成功：換掉 plan、重畫
 *   changed()   核對中的狀態變了（更新套用按鈕）
 * production：ApplyProduction，靜態版是 null。newId：核准編號
 * @typedef {object} ApplyHost
 * @property {() => PlanState} plan
 * @property {() => ApplyTerms} terms
 * @property {ApplyShowcase | null} showcase
 * @property {(out: object) => void} commit
 * @property {() => void} changed
 * @param {{ host: ApplyHost, production?: ApplyProduction | null, now?: () => Date, newId?: () => string,
 *   simulate?: typeof runLayout }} deps
 */
export function createPlanApply({ host, production = null, now = () => new Date(), newId = () => crypto.randomUUID(), simulate = runLayout }) {
  let applying = false;
  let pending = null; // { key, body }：還沒收到它建的批次的請求
  const options = () => ({ production, showcase: host.showcase, now, simulate, commit: out => host.commit(out) });

  // 同一份草稿、同一個情境沿用同一份請求
  function request(applied, run, scenario) {
    const key = JSON.stringify([applied.basis.draftId, applied.basis.draftRevision, scenario]);
    if (pending?.key !== key) pending = { key, body: batchInput(applied, run,
      { approvalId: newId(), scenario: presetScenario(scenario, operationsOf(run)) }) };
    return pending.body;
  }
  // 3. 複核：回原因或 null
  function recheck(asked, terms) {
    const current = host.terms();
    if (host.plan() !== asked) return '核對期間草稿改過了，請檢查後再套用';
    if (current.scenario !== terms.scenario) return '核對期間換了情境，請檢查後再套用';
    if (current.lease !== terms.lease) return '核對期間控制權換過了，請再按一次套用';
    return null;
  }
  // 「建立批次／再生產一批」能不能按。live：正式布局的 runLayout 結果
  const createBlock = live => !production ? null : applying ? VERIFYING : serviceBlock(production)
    ?? (live.run.stats ? null : `正式布局不能生產：${live.problems[0]}`);

  return {
    get applying() { return applying; },
    // 套用按鈕能不能按
    block: () => blockOf(production, host.showcase),
    createBlock,
    // 套用按鈕。核對中再按回 null（不做事）。擋下或不可行回 { problems }；核對不過或複核不符另帶 retry: true，
    // 按鈕留著可以再送一次。成功回提交的 { plan, result }，接著由呼叫端 produce
    async apply() {
      if (applying) return null;
      const asked = host.plan(), terms = host.terms();
      const prepared = prepareApply(asked, options());
      if (prepared.problems || !production) return prepared.problems ? prepared : commitApply(prepared, options());
      const body = request(prepared.out.plan.applied, prepared.out.result.run, terms.scenario);
      applying = true;
      host.changed();
      let reason;
      try { reason = await production.verify(body); } finally { applying = false; }
      reason ??= recheck(asked, terms);
      if (reason) return { plan: asked, problems: [reason], retry: true };
      const done = commitApply(prepared, options());
      return done.problems ? { ...done, retry: true } : done;
    },
    // 用正式布局建批。剛套用的沿用核對過的同一份請求。回批次或 null（擋下或失敗，原因在 production.error）
    async produce(live, { autoStart = false } = {}) {
      if (!production || createBlock(live)) return null;
      // 回覆遺失的那一批已經從帳上看到、也結束了：這次是再生產，不是重送
      const seen = production.batch;
      if (seen && FINAL.has(production.status()) && seen.run.approval?.id === pending?.body.approval.id) pending = null;
      const body = request(host.plan().applied, live.run, host.terms().scenario);
      const run = await production.create(body, { autoStart, onOpen: created => host.showcase?.bound(created.id, created.orderId) });
      if (run && run.approval?.id === pending?.body.approval.id) pending = null;
      if (!run && host.showcase?.state?.phase === 'producing') host.showcase.pause(production.error);
      return run;
    },
  };
}
