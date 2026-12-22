// 版本清單（P7-3）：資料卷裡的 versions.json 記這份資料被哪些版本的服務開過，備份會一起帶走。跟上一筆相同就不寫。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTING } from '../src/config.js';

export function recordVersion(dir, { version, now = Date.now }) {
  const file = join(dir, 'versions.json'), list = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const entry = { factory: version, node: process.version, routing: ROUTING.network }, { at, ...last } = list.at(-1) ?? {};
  if (JSON.stringify(last) === JSON.stringify(entry)) return list;
  list.push({ at: new Date(now()).toISOString(), ...entry });
  writeFileSync(`${file}.tmp`, JSON.stringify(list, null, 1));
  renameSync(`${file}.tmp`, file);
  return list;
}
