// 数据表结构：列名与状态（本地数据表和飞书表格都用这一套）。
// 单独放在这里，避免 index.js 与各数据源实现互相引用。

/** 插件认识的全部列。表头只必须有 REQUIRED_COLUMNS，其他列可选（没有的列不读也不写）。 */
export const COLUMNS = Object.freeze([
  '手机号',
  '客户名',
  '公司',
  '国家',
  '话术模板',
  '状态',
  '发送时间',
  '已发内容',
  '失败原因',
  '最后回复时间',
  '备注',
]);

export const REQUIRED_COLUMNS = Object.freeze(['手机号', '状态']);

/**
 * 插件使用的状态。表格里也可以写其他自定义状态（例如根据聊天内容自己判断的进度），插件原样保留、不会改动。
 * 流程：未建联 → 发送中 → 已建联·等待回复 →（客户回复）主动联系·等待Amazon主页
 */
export const STATUS = Object.freeze({
  PENDING: '未建联',
  SENDING: '发送中',
  SENT: '已建联·等待回复',
  REPLIED: '主动联系·等待Amazon主页',
  NOT_REGISTERED: '号码未注册',
  FAILED: '发送失败',
  SKIPPED: '跳过',
});

/** 内置状态（下拉框里的选项）。 */
export const STATUS_LIST = Object.freeze(Object.values(STATUS));

// 旧版本的状态名、常见写法 → 现在的状态
const ALIASES = {
  待发送: STATUS.PENDING,
  未建连: STATUS.PENDING,
  已发送: STATUS.SENT,
  已回复: STATUS.REPLIED,
  失败: STATUS.FAILED,
};

// 比较时忽略空格和中间的点（· ・ • ‧ . 。），不区分大小写
const keyOf = (s) => String(s).replace(/[\s·・•‧.。]/g, '').toLowerCase();
const BY_KEY = new Map([...STATUS_LIST.map((s) => [keyOf(s), s]), ...Object.entries(ALIASES).map(([k, v]) => [keyOf(k), v])]);

/** 规范化状态：空 → 未建联；内置状态的不同写法、旧状态名 → 标准写法；其他（自定义状态）原样返回。 */
export function normalizeStatus(value) {
  const text = String(value ?? '').trim();
  if (!text) return STATUS.PENDING;
  return BY_KEY.get(keyOf(text)) || text;
}

export function isBuiltinStatus(status) {
  return STATUS_LIST.includes(status);
}

/** 已经建联过（已建联、已回复，以及所有自定义状态）。同号码的「未建联」记录会自动跳过。 */
export function isContacted(status) {
  return status === STATUS.SENT || status === STATUS.REPLIED || !isBuiltinStatus(status);
}

/** 收到客户回复时，这些状态会改为「主动联系·等待Amazon主页」；自定义状态是你手动判断的，不会被覆盖。 */
export const REPLY_UPDATABLE = Object.freeze([STATUS.PENDING, STATUS.SENT, STATUS.FAILED, STATUS.SKIPPED]);
