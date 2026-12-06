// 统一数据源接口。业务代码只能通过这里读写数据表，不能直接碰存储。
// 根据设置里的「数据源」(settings.dataSource) 选择具体实现：local 本地数据表 / feishu-sheet 飞书电子表格。
// 新增数据源时，只需在 IMPLEMENTATIONS 里登记，其他代码不用改。
import { getSettings } from '../shared/storage.js';
import * as local from './local.js';
import * as feishuSheet from './feishu-sheet.js';

import { logEvent, EVENT } from '../shared/events.js';
import { STATUS, normalizeStatus, normalizeIntent, normalizeStage, isFollowUpStopped, tagOptions, coopOptions } from './schema.js';
import { addToBlacklist } from '../shared/blacklist.js';
import { noteStageChange } from '../shared/coop-state.js';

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
  INTENT_LIST,
  INTENT_UNKNOWN,
  STAGE_LIST,
  STOP_STAGES,
  normalizeIntent,
  normalizeStage,
  isFollowUpStopped,
  tagOptions,
  COOP_STAGES,
  COOP_END_STAGES,
  COOP_STOP,
  COOP_REFUSED,
  coopOptions,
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

/** 全部记录。 */
export async function listAll() {
  return (await current()).listAll();
}

/** 状态为「未建联」的记录。 */
export async function listPending() {
  return (await current()).listPending();
}

/** 新增记录：rows 是以列名为键的对象数组，返回新增后的记录。 */
export async function addRecords(rows) {
  return (await current()).addRecords(rows);
}

/** 状态 / 意向 / 阶段有变化时写一条日志（shared/events.js）。表格里没有这一列（没写进去）的不记。 */
async function logChanges(updated, fields) {
  const prev = updated?.previous;
  if (!prev) return;
  const skipped = updated.skippedColumns || [];
  const wrote = (col) => Object.hasOwn(fields, col) && !skipped.includes(col);
  const phone = updated.手机号;
  if (wrote('状态') && normalizeStatus(prev.状态) !== normalizeStatus(updated.状态)) {
    await logEvent({ type: EVENT.STATUS, phone, from: normalizeStatus(prev.状态), to: normalizeStatus(updated.状态) });
  }
  if (wrote('意向') && normalizeIntent(prev.意向) !== normalizeIntent(updated.意向)) {
    await logEvent({ type: EVENT.INTENT, phone, field: '意向', from: normalizeIntent(prev.意向), to: normalizeIntent(updated.意向) });
  }
  if (wrote('阶段') && normalizeStage(prev.阶段) !== normalizeStage(updated.阶段)) {
    await logEvent({ type: EVENT.INTENT, phone, field: '阶段', from: normalizeStage(prev.阶段), to: normalizeStage(updated.阶段) });
  }
  if (wrote('合作阶段') && normalizeStage(prev.合作阶段) !== normalizeStage(updated.合作阶段)) {
    await logEvent({ type: EVENT.INTENT, phone, field: '合作阶段', from: normalizeStage(prev.合作阶段), to: normalizeStage(updated.合作阶段) });
    await noteStageChange(phone, normalizeStage(updated.合作阶段)); // 停留提醒从现在开始算
  }
}

const strip = (rec) => {
  if (!rec) return rec;
  const { previous, ...rest } = rec;
  return rest;
};

/**
 * 更新一条记录的部分字段，返回更新后的记录。
 * - 状态、意向、阶段有变化时自动写日志（所有地方的修改都经过这里）。
 * - 阶段改成「停止跟进」的阶段（设置里可选，默认已成交 / 已流失）：清空「下次跟进时间」；状态是「待跟进」的改成「已建联·等待回复」，不再跟进。
 * - 合作阶段改成停止跟进的阶段（设置里可选，默认已完成 / 不符合要求）：同样停止跟进；改成「等同已拒绝」的阶段（默认不感兴趣）：状态「已拒绝」+ 黑名单。
 */
export async function updateRecord(id, fields) {
  const impl = await current();
  const patch = { ...fields };
  const coop = Object.hasOwn(patch, '合作阶段') ? normalizeStage(patch.合作阶段) : null;
  const settings = Object.hasOwn(patch, '阶段') || coop !== null ? await getSettings() : null;
  if (Object.hasOwn(patch, '阶段') && tagOptions(settings).stopStages.includes(normalizeStage(patch.阶段))) patch.下次跟进时间 = '';
  const co = coop !== null ? coopOptions(settings) : null;
  if (coop && co.stop.includes(coop)) patch.下次跟进时间 = '';
  if (coop && coop === co.refused) {
    patch.下次跟进时间 = '';
    patch.状态 = STATUS.REFUSED;
    if (!Object.hasOwn(fields, '失败原因')) patch.失败原因 = `合作阶段改为「${coop}」，已加入黑名单`;
  }
  let updated = await impl.updateRecord(id, patch);
  await logChanges(updated, patch);
  if (coop && coop === co.refused && updated?.手机号) await addToBlacklist(updated.手机号, `合作阶段：${coop}`);
  if (settings && isFollowUpStopped(updated, settings) && normalizeStatus(updated.状态) === STATUS.FOLLOW_UP) {
    const stop = { 状态: STATUS.SENT };
    const again = await impl.updateRecord(updated.id, stop);
    await logChanges(again, stop);
    updated = { ...again, skippedColumns: [...new Set([...(updated.skippedColumns || []), ...(again.skippedColumns || [])])] };
  }
  return strip(updated);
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
