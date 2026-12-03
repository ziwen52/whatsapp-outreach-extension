// 统一数据源接口。业务代码只能通过这里读写数据表，不能直接碰存储。
// 根据设置里的「数据源」(settings.dataSource) 选择具体实现：local 本地数据表 / feishu-sheet 飞书电子表格。
// 新增数据源时，只需在 IMPLEMENTATIONS 里登记，其他代码不用改。
import { getSettings } from '../shared/storage.js';
import * as local from './local.js';
import * as feishuSheet from './feishu-sheet.js';

export { COLUMNS, REQUIRED_COLUMNS, FOLLOW_UP_COLUMNS, STATUS, STATUS_LIST, normalizeStatus, isBuiltinStatus, isContacted, REPLY_UPDATABLE } from './schema.js';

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

/** 更新一条记录的部分字段，返回更新后的记录。 */
export async function updateRecord(id, fields) {
  return (await current()).updateRecord(id, fields);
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
