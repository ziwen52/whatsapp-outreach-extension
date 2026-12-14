// 本地数据表：记录以数组形式存放在 chrome.storage.local 的 ds_local_records 键下。
// 每条记录 = { id, createdAt, ...11 个列 }。所有写入经过 shared/storage.js 的锁串行执行。
// 状态读写时都经过 normalizeStatus：旧版本的状态名自动换成现在的写法，自定义状态原样保留。
import { KEYS, get, update, onKeyChanged, getSettings } from '../shared/storage.js';
import { normalizePhone } from '../shared/phone.js';
import { COLUMNS, STATUS, normalizeStatus } from './schema.js';

const KEY = KEYS.LOCAL_RECORDS;

/** 只保留已知列，值统一转成字符串，状态规范化（允许自定义状态）。 */
function pickFields(fields) {
  const out = {};
  for (const col of COLUMNS) {
    if (fields && Object.hasOwn(fields, col)) {
      out[col] = fields[col] == null ? '' : String(fields[col]);
    }
  }
  if (Object.hasOwn(out, '状态') && out.状态.trim() !== '') out.状态 = normalizeStatus(out.状态);
  return out;
}

const withStatus = (r) => ({ ...r, 状态: normalizeStatus(r.状态) });

/** 读取时号码按「默认国家区号」规范化（例如旧数据里没写区号的美国号码补上 1），不改存储里的原值。 */
export async function listAll() {
  const { defaultCountryCode } = await getSettings();
  return (await get(KEY, [])).map((r) => {
    const rec = withStatus(r);
    const n = normalizePhone(rec.手机号, { defaultCountryCode });
    if (n.valid) rec.手机号 = n.phone;
    return rec;
  });
}

export async function listPending() {
  return (await listAll()).filter((r) => r.状态 === STATUS.PENDING);
}

/** 新增记录，返回新增后的完整记录（含 id、createdAt）。 */
export function addRecords(rows) {
  const now = Date.now();
  const created = rows.map((row) => {
    const fields = pickFields(row);
    const record = { id: crypto.randomUUID(), createdAt: now };
    for (const col of COLUMNS) record[col] = fields[col] ?? '';
    if (!record.状态) record.状态 = STATUS.PENDING;
    return record;
  });
  if (created.length === 0) return Promise.resolve([]);
  return update(KEY, [], (records) => ({ value: records.concat(created), result: created }));
}

/** 更新一条记录的部分字段，返回更新后的记录；找不到时抛错。 */
export function updateRecord(id, fields) {
  const patch = pickFields(fields);
  if (Object.hasOwn(patch, '状态') && patch.状态.trim() === '') throw new Error('状态不能为空');
  return update(KEY, [], (records) => {
    const index = records.findIndex((r) => r.id === id);
    if (index < 0) throw new Error(`找不到记录：${id}`);
    const next = records.slice();
    next[index] = withStatus({ ...records[index], ...patch });
    // previous：改之前的状态 / 意向 / 阶段 / 合作阶段（index.js 据此写「状态变化」「阶段变化」日志），不存入数据表
    const old = records[index];
    const previous = { 状态: normalizeStatus(old.状态), 意向: old.意向 ?? '', 阶段: old.阶段 ?? '', 合作阶段: old.合作阶段 ?? '', 主页审核: old.主页审核 ?? '', 视频审核: old.视频审核 ?? '', 报名审核: old.报名审核 ?? '' };
    return { value: next, result: { ...next[index], previous } };
  });
}

/** 删除记录，返回实际删除的条数。 */
export function deleteRecords(ids) {
  const idSet = new Set(ids);
  return update(KEY, [], (records) => {
    const next = records.filter((r) => !idSet.has(r.id));
    return { value: next, result: records.length - next.length };
  });
}

/** 数据变化时回调（任何页面或后台写入都会触发），返回取消监听的函数。 */
export function onChange(callback) {
  return onKeyChanged(KEY, () => callback());
}
