// 统一数据源接口。业务代码只能通过这里读写数据表，不能直接碰存储。
// 根据设置里的「数据源」(settings.dataSource) 选择具体实现：local 本地数据表 / feishu-sheet 飞书电子表格。
// 新增数据源时，只需在 IMPLEMENTATIONS 里登记，其他代码不用改。
import { KEYS, get, update, getSettings } from '../shared/storage.js';
import * as local from './local.js';
import * as feishuSheet from './feishu-sheet.js';

import { logEvent, EVENT } from '../shared/events.js';
import { STATUS, normalizeStatus, normalizeStage, isFollowUpStopped, STOP_STAGES, COOP, canChangeStage, mapOldStage, OLD_STAGE_MAP, stageInfo } from './schema.js';
import { addToBlacklist } from '../shared/blacklist.js';
import { stageEffects, planReceipt } from '../shared/flow.js';
import { noteStageEntered, setReceipt } from '../shared/coop-state.js';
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

/** 读到的旧合作阶段名换成新流程里的名字（飞书表格还没写回时也照样按新流程处理）。 */
const withNewStage = (r) => (r && OLD_STAGE_MAP[String(r.合作阶段 ?? '').trim()] ? { ...r, 合作阶段: mapOldStage(r.合作阶段) } : r);

/** 全部记录。 */
export async function listAll() {
  return (await (await current()).listAll()).map(withNewStage);
}

/** 状态为「未建联」的记录。 */
export async function listPending() {
  return (await (await current()).listPending()).map(withNewStage);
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
  const again = await impl.updateRecord(updated.id, stop);
  await logChanges(again, stop);
  return { ...again, skippedColumns: [...new Set([...(updated.skippedColumns || []), ...(again.skippedColumns || [])])] };
}

/**
 * 更新一条记录的部分字段，返回更新后的记录。
 * - 状态、意向、阶段有变化时自动写日志（所有地方的修改都经过这里）。
 * - 阶段改成已成交 / 已流失：清空「下次跟进时间」；状态是「待跟进」的改成「已建联·等待回复」，不再跟进。
 * - 合作阶段不能在这里改，一律用 changeStage（v0.15.0 起）。
 */
export async function updateRecord(id, fields) {
  if (Object.hasOwn(fields || {}, '合作阶段')) throw new Error('合作阶段只能通过 changeStage 修改');
  const impl = await current();
  const patch = { ...fields };
  const touched = Object.hasOwn(patch, '阶段');
  if (touched && STOP_STAGES.includes(normalizeStage(patch.阶段))) patch.下次跟进时间 = '';
  let updated = await impl.updateRecord(id, patch);
  await logChanges(updated, patch);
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
    const same = await impl.updateRecord(record.id, fields);
    await logChanges(same, fields);
    return strip(same);
  }
  const now = Date.now();
  const effects = stageEffects(record, to, now);
  const patch = { ...fields, ...effects.patch, 合作阶段: to };
  let updated = await impl.updateRecord(record.id, patch);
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
    const old = records.filter((r) => OLD_STAGE_MAP[String(r.合作阶段 ?? '').trim()]);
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
