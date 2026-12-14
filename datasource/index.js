// 统一数据源接口。业务代码只能通过这里读写数据表，不能直接碰存储。
// 根据设置里的「数据源」(settings.dataSource) 选择具体实现：local 本地数据表 / feishu-sheet 飞书电子表格。
// 新增数据源时，只需在 IMPLEMENTATIONS 里登记，其他代码不用改。
import { KEYS, get, update, getSettings } from '../shared/storage.js';
import * as local from './local.js';
import * as feishuSheet from './feishu-sheet.js';

import { logEvent, EVENT } from '../shared/events.js';
import { STATUS, normalizeStatus, normalizeStage, isFollowUpStopped, STOP_STAGES, COOP, canChangeStage, mapOldStage, OLD_STAGE_MAP, V015_STAGE_MAP, REMOVED_STAGES_V018, REVIEW_COLUMNS, v018ReviewFields, stageInfo } from './schema.js';
import { addToBlacklist } from '../shared/blacklist.js';
import { stageEffects, planReceipt } from '../shared/flow.js';
import { noteStageEntered, noteReviewChange, setReceipt } from '../shared/coop-state.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('数据表');

export {
  COLUMNS,
  REQUIRED_COLUMNS,
  FOLLOW_UP_COLUMNS,
  STATUS,
  STATUS_LIST,
  normalizeStatus,
  isBuiltinStatus,
  isContacted,
  REPLY_UPDATABLE,
  STAGE_LIST,
  STOP_STAGES,
  DEAL_STAGE,
  normalizeStage,
  isFollowUpStopped,
  COOP_STAGES,
  COOP_END_STAGES,
  COOP_STOP,
  COOP_REFUSED,
  COOP,
  FLOW,
  FLOW_STAGES,
  FLOW_END_STAGES,
  SOURCE,
  BY,
  AI_STAGE_TRANSITIONS,
  canChangeStage,
  stageInfo,
  mapOldStage,
  INTENT_UNKNOWN,
  INTENT_LIST,
  normalizeIntent,
  intentOptions,
  VIDEO_REVIEW_OPTIONS,
  REVIEW,
  REVIEW_COL,
  REVIEW_KEYS,
  REVIEW_COLUMNS,
  REVIEW_LABEL,
  REVIEW_VALUES,
  reviewOf,
  AI_INIT_TARGETS,
  REMOVED_STAGES_V018,
} from './schema.js';

const IMPLEMENTATIONS = {
  local,
  'feishu-sheet': feishuSheet,
};

export const DATA_SOURCE_OPTIONS = Object.freeze([
  { value: 'local', label: '本地数据表（保存在浏览器中）', available: true },
  { value: 'feishu-sheet', label: '飞书电子表格', available: true },
]);

async function current() {
  const { dataSource } = await getSettings();
  const impl = IMPLEMENTATIONS[dataSource];
  if (!impl) throw new Error(`暂不支持的数据源：${dataSource}`);
  return impl;
}

/**
 * 读到的旧合作阶段名换成新流程里的名字（飞书表格还没写回时也照样按新流程处理）；
 * v0.18.0 删掉的审核阶段同时补上三项资料的审核状态（只补空的）。
 */
const withNewStage = (r) => (r && OLD_STAGE_MAP[String(r.合作阶段 ?? '').trim()] ? { ...r, ...v018ReviewFields(r), 合作阶段: mapOldStage(r.合作阶段) } : r);

// ---- 三项资料的审核列：飞书表格缺少这几列时存在本机（review_local），读出来时补上 ----

const reviewLocal = () => get(KEYS.REVIEW_LOCAL, {});

/** 表格里是空的审核列用本机存的值补上。 */
function withLocalReview(r, store) {
  const mine = r && store[r.手机号];
  if (!mine) return r;
  const add = {};
  for (const col of REVIEW_COLUMNS) if (mine[col] && !String(r[col] ?? '').trim()) add[col] = mine[col];
  return Object.keys(add).length ? { ...r, ...add } : r;
}

async function readAll(fn) {
  const [list, store] = await Promise.all([fn(), reviewLocal()]);
  return list.map((r) => withLocalReview(withNewStage(r), store));
}

/**
 * 写过的审核列：表格里没有这一列（skippedColumns）的存进本机，写进表格的从本机删掉。
 * 返回补上本机值的记录（skippedColumns 里去掉存进本机的审核列，另给 reviewLocal：存在本机的列名）。
 */
async function keepReviewLocally(updated, patch) {
  const cols = REVIEW_COLUMNS.filter((c) => Object.hasOwn(patch, c));
  if (!cols.length || !updated?.手机号) return updated;
  const skipped = updated.skippedColumns || [];
  const phone = updated.手机号;
  const localCols = cols.filter((c) => skipped.includes(c));
  await update(KEYS.REVIEW_LOCAL, {}, (store) => {
    const mine = { ...(store?.[phone] || {}) };
    for (const c of cols) {
      if (localCols.includes(c)) mine[c] = String(patch[c] ?? '');
      else delete mine[c];
    }
    const next = { ...(store || {}) };
    if (Object.values(mine).some(Boolean)) next[phone] = mine;
    else delete next[phone];
    return { value: next };
  });
  if (!localCols.length) return updated;
  const out = { ...updated, skippedColumns: skipped.filter((c) => !localCols.includes(c)), reviewLocal: localCols };
  for (const c of localCols) out[c] = String(patch[c] ?? '');
  return out;
}

/** 写一条记录（审核列补上本机的旧值做比较，缺列的存进本机），写完记日志。 */
async function write(impl, id, patch, meta = {}) {
  const store = await reviewLocal();
  let updated = await impl.updateRecord(id, patch);
  if (updated?.previous) updated = { ...updated, previous: withLocalReview(withNewStage(updated.previous), store) };
  updated = await keepReviewLocally(updated, patch);
  await logChanges(updated, patch, meta);
  return updated;
}

/** 全部记录。 */
export async function listAll() {
  const impl = await current();
  return readAll(() => impl.listAll());
}

/** 状态为「未建联」的记录。 */
export async function listPending() {
  const impl = await current();
  return readAll(() => impl.listPending());
}

/** 新增记录：rows 是以列名为键的对象数组，返回新增后的记录。导入的旧合作阶段名换成新流程里的名字。 */
export async function addRecords(rows) {
  return (await current()).addRecords(rows.map(withNewStage));
}

/**
 * 状态 / 意向 / 阶段 / 合作阶段有变化时写一条日志（shared/events.js）。表格里没有这一列（没写进去）的不记。
 * meta：合作阶段变化的 by（me / ai / rule）、reason（原因，最多 100 字）、waitMs（离开关卡时在关卡里等了多久）。
 */
async function logChanges(updated, fields, meta = {}) {
  const prev = updated?.previous;
  if (!prev) return;
  const skipped = updated.skippedColumns || [];
  const wrote = (col) => Object.hasOwn(fields, col) && !skipped.includes(col);
  const phone = updated.手机号;
  if (wrote('状态') && normalizeStatus(prev.状态) !== normalizeStatus(updated.状态)) {
    await logEvent({ type: EVENT.STATUS, phone, from: normalizeStatus(prev.状态), to: normalizeStatus(updated.状态) });
  }
  if (wrote('意向') && normalizeStage(prev.意向) !== normalizeStage(updated.意向)) {
    await logEvent({ type: EVENT.STAGE, phone, field: '意向', from: normalizeStage(prev.意向), to: normalizeStage(updated.意向) });
  }
  if (wrote('阶段') && normalizeStage(prev.阶段) !== normalizeStage(updated.阶段)) {
    await logEvent({ type: EVENT.STAGE, phone, field: '阶段', from: normalizeStage(prev.阶段), to: normalizeStage(updated.阶段) });
  }
  if (wrote('合作阶段') && mapOldStage(prev.合作阶段) !== normalizeStage(updated.合作阶段)) {
    const extra = {};
    if (meta.by) extra.by = meta.by;
    if (meta.reason) extra.reason = String(meta.reason).slice(0, 100);
    if (Number.isFinite(meta.waitMs)) extra.waitMs = meta.waitMs;
    await logEvent({ type: EVENT.STAGE, phone, field: '合作阶段', from: mapOldStage(prev.合作阶段), to: normalizeStage(updated.合作阶段), ...extra });
  }
  // 三项资料的审核列（v0.18.0）：记「阶段变化」事件；从待审核变走时带等了多久（报表的平均等待）
  for (const col of REVIEW_COLUMNS) {
    if (!Object.hasOwn(fields, col) || (skipped.includes(col) && !(updated.reviewLocal || []).includes(col))) continue;
    const from = normalizeStage(prev[col]);
    const to = normalizeStage(updated[col]);
    if (from === to) continue;
    const waitMs = await noteReviewChange(phone, col, from, to);
    await logEvent({ type: EVENT.STAGE, phone, field: col, from, to, ...(meta.by ? { by: meta.by } : {}), ...(Number.isFinite(waitMs) ? { waitMs } : {}) });
  }
}

const strip = (rec) => {
  if (!rec) return rec;
  const { previous, ...rest } = rec;
  return rest;
};

/** 阶段改成已成交 / 已流失等停止跟进后，「待跟进」改成「已建联·等待回复」。 */
async function stopFollowUpIfNeeded(impl, updated) {
  if (!isFollowUpStopped(updated) || normalizeStatus(updated.状态) !== STATUS.FOLLOW_UP) return updated;
  const stop = { 状态: STATUS.SENT };
  const again = await write(impl, updated.id, stop);
  return { ...again, skippedColumns: [...new Set([...(updated.skippedColumns || []), ...(again.skippedColumns || [])])] };
}

/**
 * 更新一条记录的部分字段，返回更新后的记录。
 * - 状态、意向、阶段有变化时自动写日志（所有地方的修改都经过这里）。
 * - 阶段改成已成交 / 已流失：清空「下次跟进时间」；状态是「待跟进」的改成「已建联·等待回复」，不再跟进。
 * - 合作阶段不能在这里改，一律用 changeStage（v0.15.0 起）。
 */
/** meta：改审核列时的 by（me / rule / ai），写进「阶段变化」事件。 */
export async function updateRecord(id, fields, meta = {}) {
  if (Object.hasOwn(fields || {}, '合作阶段')) throw new Error('合作阶段只能通过 changeStage 修改');
  const impl = await current();
  const patch = { ...fields };
  const touched = Object.hasOwn(patch, '阶段');
  if (touched && STOP_STAGES.includes(normalizeStage(patch.阶段))) patch.下次跟进时间 = '';
  let updated = await write(impl, id, patch, { by: meta.by });
  if (touched) updated = await stopFollowUpIfNeeded(impl, updated);
  return strip(updated);
}

/** 改合作阶段被拒绝（不允许的变化）。 */
export class StageChangeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StageChangeError';
  }
}

/**
 * 改合作阶段的唯一入口：changeStage(record, next, { by, reason, fields })。
 * - by：me 我（数据表、侧边栏、审核）/ ai（v0.16）/ rule 插件的规则；按 schema.js 的 canChangeStage 校验，不允许就抛 StageChangeError 并记日志。
 * - fields：一起写的其他列（例如审核备注、合作政策）。
 * - 附带改动见 shared/flow.js 的 stageEffects：停止跟进、下单 / 收货时间、问收货提醒、骗子进黑名单。
 * - 记「阶段变化」事件（带 by、reason；离开关卡时带在关卡里等了多久 waitMs），记下进入新阶段的时间（「待我审核」用）。
 * record 要带 id、手机号和当前的合作阶段（传 listAll 读到的记录即可）。返回更新后的记录。
 */
export async function changeStage(record, next, { by, reason = '', fields = {} } = {}) {
  if (!record?.id) throw new Error('找不到这条记录');
  if (Object.hasOwn(fields, '合作阶段')) throw new Error('合作阶段请用 next 参数');
  const from = mapOldStage(record.合作阶段);
  const to = normalizeStage(next);
  const verdict = canChangeStage(from, to, by);
  if (!verdict.ok) {
    log.warn('拒绝修改合作阶段', verdict.reason);
    throw new StageChangeError(verdict.reason);
  }
  const impl = await current();
  if (from === to) {
    if (!Object.keys(fields).length) return record;
    return strip(await write(impl, record.id, fields, { by }));
  }
  const now = Date.now();
  const effects = stageEffects(record, to, now);
  const patch = { ...fields, ...effects.patch, 合作阶段: to };
  const store = await reviewLocal();
  let updated = await impl.updateRecord(record.id, patch);
  if (updated?.previous) updated = { ...updated, previous: withLocalReview(withNewStage(updated.previous), store) };
  updated = await keepReviewLocally(updated, patch);
  if ((updated?.skippedColumns || []).includes('合作阶段')) return strip(updated); // 飞书表格没有这一列
  const phone = updated.手机号 || record.手机号;
  const prevEntry = await noteStageEntered(phone, to, now);
  const waitMs = stageInfo(from)?.gate && prevEntry?.stage === from ? now - prevEntry.at : undefined;
  await logChanges(updated, patch, { by, reason, waitMs });
  log.step('合作阶段变化', { phone, result: `${from || '空'} → ${to || '空'}（${by}）` });
  if (effects.blacklist && phone) {
    await addToBlacklist(phone, `合作阶段：${to}`);
    await logEvent({ type: EVENT.SCAM, phone, by });
  }
  if (effects.receipt === 'plan') {
    const settings = await getSettings();
    await setReceipt(phone, planReceipt(now, settings.receiptAskDays));
  } else if (effects.receipt === 'cancel') {
    await setReceipt(phone, null);
  }
  updated = await stopFollowUpIfNeeded(impl, updated);
  return strip(updated);
}

/** v0.15.0 迁移前的合作阶段备份（只写一次，以后只追加没备份过的记录），可在设置页导出。 */
export const STAGE_BACKUP_KEY = KEYS.STAGE_BACKUP;

/**
 * v0.15.0：把旧合作阶段（有意向、已确认、待寄样、已寄样、视频已发布、已完成）写回成新流程里的名字。
 * 先备份旧值（STAGE_BACKUP_KEY），再一条条写回；本地数据表每次都检查，飞书表格只在当前数据源是飞书时处理。
 * 不改动其他列，不记「阶段变化」事件（报表不受影响）。可重复运行：没有旧值就什么都不写。
 * 返回 { local, feishu, errors }（写回的条数、失败说明）。
 */
export async function migrateOldStages() {
  const { dataSource } = await getSettings();
  const sources = [['local', local]];
  if (dataSource === 'feishu-sheet') sources.push(['feishu-sheet', feishuSheet]);
  const result = { local: 0, feishu: 0, errors: [] };
  for (const [name, impl] of sources) {
    let records;
    try {
      records = await impl.listAll();
    } catch (err) {
      result.errors.push(`${name === 'local' ? '本地数据表' : '飞书表格'}读取失败：${err.message}`);
      continue;
    }
    const old = records.filter((r) => V015_STAGE_MAP[String(r.合作阶段 ?? '').trim()]);
    if (!old.length) continue;
    await update(STAGE_BACKUP_KEY, null, (cur) => {
      const backup = cur && Array.isArray(cur.records) ? cur : { at: Date.now(), version: '0.15.0', records: [] };
      const seen = new Set(backup.records.map((x) => `${x.source}|${x.id}|${x.phone}`));
      const add = old
        .map((r) => ({ source: name, id: r.id, phone: r.手机号, name: r.客户名 || '', old: String(r.合作阶段).trim(), next: mapOldStage(r.合作阶段) }))
        .filter((x) => !seen.has(`${x.source}|${x.id}|${x.phone}`));
      return { value: add.length ? { ...backup, records: [...backup.records, ...add] } : backup };
    });
    for (const r of old) {
      try {
        await impl.updateRecord(r.id, { 合作阶段: mapOldStage(r.合作阶段) });
        result[name === 'local' ? 'local' : 'feishu'] += 1;
      } catch (err) {
        result.errors.push(`${r.手机号 ? `尾号 ${String(r.手机号).slice(-4)}` : r.id}：${err.message}`);
      }
    }
  }
  return result;
}

/** 读取迁移备份（设置页导出用），没有返回 null。 */
export function getStageBackup() {
  return get(STAGE_BACKUP_KEY, null);
}

/**
 * v0.18.0：删掉的五个审核阶段（资料待审核、待验证视频、视频待审核、待填报名、报名待确认）写回成「收集资料」，
 * 同时按 V018_REVIEW_MAP 补上三项资料的审核状态（只补空的；飞书表格缺这几列的存在本机）。
 * 先备份旧值（coop_stage_backup_v018，只追加），再一条条写回；本地每次检查，飞书只在当前数据源是飞书时处理，写不进去的下次启动再试。
 * 不记「阶段变化」事件。返回 { local, feishu, errors, phones }（phones：写回了的号码，用来改「进入阶段的时间」、回访记下的阶段）。
 */
export async function migrateV018Stages() {
  const { dataSource } = await getSettings();
  const sources = [['local', local]];
  if (dataSource === 'feishu-sheet') sources.push(['feishu-sheet', feishuSheet]);
  const result = { local: 0, feishu: 0, errors: [], phones: [] };
  const store = await reviewLocal();
  for (const [name, impl] of sources) {
    let records;
    try {
      records = await impl.listAll();
    } catch (err) {
      result.errors.push(`${name === 'local' ? '本地数据表' : '飞书表格'}读取失败：${err.message}`);
      continue;
    }
    const old = records.filter((r) => REMOVED_STAGES_V018.includes(String(r.合作阶段 ?? '').trim()));
    if (!old.length) continue;
    await update(KEYS.STAGE_BACKUP_V018, null, (cur) => {
      const backup = cur && Array.isArray(cur.records) ? cur : { at: Date.now(), version: '0.18.0', records: [] };
      const seen = new Set(backup.records.map((x) => `${x.source}|${x.id}|${x.phone}`));
      const add = old
        .map((r) => ({
          source: name,
          id: r.id,
          phone: r.手机号,
          name: r.客户名 || '',
          old: String(r.合作阶段).trim(),
          next: mapOldStage(r.合作阶段),
          reviews: Object.fromEntries(REVIEW_COLUMNS.map((c) => [c, String(r[c] ?? '')])),
        }))
        .filter((x) => !seen.has(`${x.source}|${x.id}|${x.phone}`));
      return { value: add.length ? { ...backup, records: [...backup.records, ...add] } : backup };
    });
    for (const r of old) {
      try {
        const patch = { ...v018ReviewFields(withLocalReview(r, store)), 合作阶段: mapOldStage(r.合作阶段) };
        await keepReviewLocally(await impl.updateRecord(r.id, patch), patch);
        result[name === 'local' ? 'local' : 'feishu'] += 1;
        if (r.手机号) result.phones.push(r.手机号);
      } catch (err) {
        result.errors.push(`${r.手机号 ? `尾号 ${String(r.手机号).slice(-4)}` : r.id}：${err.message}`);
      }
    }
  }
  return result;
}

/** v0.18.0 迁移备份（设置页导出用），没有返回 null。 */
export function getStageBackupV018() {
  return get(KEYS.STAGE_BACKUP_V018, null);
}

/** 飞书表格缺少的审核列（本地数据表返回空数组）；界面上提示我加列。 */
export async function missingReviewColumns() {
  const impl = await current();
  if (typeof impl.missingColumns !== 'function') return [];
  try {
    const missing = await impl.missingColumns();
    return REVIEW_COLUMNS.filter((c) => missing.includes(c));
  } catch {
    return [];
  }
}

/** 删除记录，返回删除条数。 */
export async function deleteRecords(ids) {
  return (await current()).deleteRecords(ids);
}

/**
 * 辅助接口：数据变化时回调，返回取消监听的函数。
 * 用于界面自动刷新；不支持推送的数据源（如以后的飞书）可改为定时轮询实现。
 */
export function onChange(callback) {
  const unsubscribers = Object.values(IMPLEMENTATIONS)
    .filter((impl) => typeof impl.onChange === 'function')
    .map((impl) => impl.onChange(callback));
  return () => unsubscribers.forEach((fn) => fn());
}
