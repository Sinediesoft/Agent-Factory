// 控制權（P7-3）：同時只有一個分頁能寫入。每次取得、接手或重新載入都給新的編號（epoch），寫入要帶編號，
// 舊編號一律拒絕，所以舊分頁晚到的請求改不了東西。紀錄留在 production.sqlite，服務重啟後編號接著往上，租約照舊有效。
//   結束原因 ended_by：reload 同一個分頁重新載入、takeover 別人按了接手、expired 沒有續租
// 控制權只管「誰能下指令」。私有服務由伺服器推進批次，分頁關閉或租約逾期不會停線。
import { DatabaseSync } from 'node:sqlite';

export const LEASE_MS = 30000; // 分頁每 10 秒續租（src/control.js）
const SCHEMA = `
create table if not exists control_leases (epoch integer primary key autoincrement, holder text not null, who text,
  acquired_at integer not null, expires_at integer not null, renewals integer not null default 0, ended_at integer, ended_by text);
`;
const fail = (code, message) => ({ ok: false, code, message });

export class ControlLease {
  #db; #now; #leaseMs;

  constructor({ path = ':memory:', now = Date.now, leaseMs = LEASE_MS } = {}) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
    this.#now = now;
    this.#leaseMs = leaseMs;
  }

  close() { this.#db.close(); }

  #latest() { return this.#db.prepare('select * from control_leases order by epoch desc limit 1').get(); }
  #view = row => ({ epoch: row.epoch, who: row.who, acquired_at: row.acquired_at, expires_at: row.expires_at });

  // 目前有效的控制權，沒有人握著是 null
  current() {
    const row = this.#latest();
    return row && !row.ended_at && row.expires_at > this.#now() ? this.#view(row) : null;
  }

  // holder 是分頁自己的代號，who 是登入帳號。別人握著時要明確 take 才接手
  acquire({ holder, who = null, take = false }) {
    if (typeof holder !== 'string' || !holder || holder.length > 100) return fail('bad_request', '要有 holder');
    const now = this.#now(), row = this.#latest(), live = this.current();
    if (live && row.holder !== holder && !take) return { ...fail('control_held', '另一個分頁握有控制權'), control: live };
    this.#db.exec('begin immediate');
    try {
      if (row && !row.ended_at) this.#db.prepare('update control_leases set ended_at = ?, ended_by = ? where epoch = ?')
        .run(live ? now : row.expires_at, !live ? 'expired' : row.holder === holder ? 'reload' : 'takeover', row.epoch);
      this.#db.prepare('insert into control_leases (holder, who, acquired_at, expires_at) values (?, ?, ?, ?)')
        .run(holder, who, now, now + this.#leaseMs);
      this.#db.exec('commit');
    } catch (error) {
      this.#db.exec('rollback');
      throw error;
    }
    return { ok: true, control: this.current() };
  }

  renew(epoch) {
    const problem = this.check(epoch);
    if (problem) return problem;
    this.#db.prepare('update control_leases set expires_at = ?, renewals = renewals + 1 where epoch = ?').run(this.#now() + this.#leaseMs, epoch);
    return { ok: true, control: this.current() };
  }

  // 這個編號現在能不能寫入。可以回 null。
  //   control_expired：逾期了但沒有人接手，重新取得就能繼續；control_lost：已經有更新的編號，不能自動搶回
  check(epoch) {
    const row = this.#latest();
    if (!Number.isInteger(epoch) || !row || row.epoch !== epoch)
      return { ...fail('control_lost', '這個分頁沒有控制權，只能查看'), control: this.current() };
    return row.expires_at > this.#now() ? null : fail('control_expired', '控制權逾期，請重新取得');
  }

  history() { return this.#db.prepare('select * from control_leases order by epoch').all(); }
}

export const epochOf = req => Number(req.headers['x-control-epoch'] ?? NaN);

// 批次帳以外的寫入（Hermes 訊息與工具結果、截圖）在進各自的路由前先核對。停止 Hermes 不擋：只會讓工作結束
export function controlGate(control) {
  return async (req, res, next) => {
    const path = req.url.split('?', 1)[0];
    const guarded = !['GET', 'HEAD'].includes(req.method) && (/^\/vision\//.test(path) || (/^\/hermes\//.test(path) && !/\/stop$/.test(path)));
    const refused = guarded && control.check(epochOf(req));
    if (!refused) return next();
    res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ...refused, error: refused.message }));
  };
}
