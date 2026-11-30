// 数据表结构：列名与状态取值（固定，以后飞书表头也用这些）。
// 单独放在这里，避免 index.js 与各数据源实现互相引用。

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

export const STATUS = Object.freeze({
  PENDING: '待发送',
  SENDING: '发送中',
  SENT: '已发送',
  FAILED: '失败',
  REPLIED: '已回复',
  SKIPPED: '跳过',
});

export const STATUS_LIST = Object.freeze(Object.values(STATUS));
