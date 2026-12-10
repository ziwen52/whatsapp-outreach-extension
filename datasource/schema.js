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
  '阶段', // 已回复 / 已报价 / 已寄样 / 已成交 / 已流失，可为空
  '发送时间',
  '已发内容',
  '失败原因',
  '最后回复时间',
  '跟进轮次', // 已经发到第几轮（第 1 轮是初次打招呼）
  '上次发送时间', // 最近一轮发出的时间
  '下次跟进时间', // 到这个时间还没回复就发下一轮；空表示不再跟进
  '最后客户消息', // 客户最近一条消息（截断到 200 字），聊天内容不另外保存
  // 达人合作（v0.10.0）
  '合作品牌', // 品牌名，对应设置里的品牌配置（话术里的 {品牌名} 等按它替换）
  'TK 账号',
  '粉丝数', // 手填，可选
  '合作阶段', // 见 COOP_STAGES / COOP_END_STAGES
  '款式/颜色',
  '收件地址', // 只写「城市, 国家」；完整地址加密存在本机（shared/address.js）
  '物流单号',
  '视频链接',
  '视频审核结果',
  '人工跟进', // 「人工跟进中（至 …）」：我手动发过消息，这段时间他再发消息不通知；清空即结束
  '备注',
]);

/** 自动跟进需要的列（飞书表格缺少时不安排跟进）。 */
export const FOLLOW_UP_COLUMNS = Object.freeze(['跟进轮次', '上次发送时间', '下次跟进时间']);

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
  FOLLOW_UP: '待跟进', // 已发过，到「下次跟进时间」还没回复就发下一轮
  ENDED_NO_REPLY: '已结束-无回复', // 所有轮次都发完了仍没回复，不再联系
  REFUSED: '已拒绝', // 对方回复了拒绝类关键词，号码进入黑名单，永不再联系
});

/** 达人合作阶段（「合作阶段」列），依次推进；另有两个结束状态。 */
export const COOP_STAGES = Object.freeze(['已建联', '有意向', '已确认', '待寄样', '已寄样', '已收货', '视频已发布', '已完成']);
export const COOP_END_STAGES = Object.freeze(['不感兴趣', '不符合要求']);
/** 合作阶段改成这些时停止自动跟进（「不感兴趣」另外等同已拒绝：进黑名单）。 */
export const COOP_STOP = Object.freeze(['已完成', '不感兴趣', '不符合要求']);
export const COOP_REFUSED = '不感兴趣';
/** 视频审核结果的常用选项（也可以写别的）。 */
export const VIDEO_REVIEW_OPTIONS = Object.freeze(['通过', '需修改', '不通过']);

/** 跟进阶段（「阶段」列），可为空。固定选项（v0.14.0 起不能自定义）。 */
export const STAGE_LIST = Object.freeze(['已回复', '已报价', '已寄样', '已成交', '已流失']);

/** 这些阶段的客户自动停止跟进。 */
export const STOP_STAGES = Object.freeze(['已成交', '已流失']);
/** 报表「新增成交数」统计的阶段。 */
export const DEAL_STAGE = '已成交';

export function normalizeStage(value) {
  return String(value ?? '').trim();
}

/**
 * 合作阶段（固定一套，v0.14.0 起不能自定义）：
 * - stages：推进中的阶段（按顺序），endStages：结束状态，all：两者合起来（下拉框、话术的「适用阶段」用）；
 * - stop：改成这些时停止自动跟进；refused：改成它等同已拒绝（状态「已拒绝」+ 黑名单）；
 * - first：第一次发出开场白后自动填的阶段；
 * - interested / shipped / received / video / done：自动推进用到的阶段。
 * 表格里已有的、不在选项里的值照样显示和保留。
 */
export const COOP = Object.freeze({
  stages: COOP_STAGES,
  endStages: COOP_END_STAGES,
  all: Object.freeze([...COOP_STAGES, ...COOP_END_STAGES]),
  stop: COOP_STOP,
  refused: COOP_REFUSED,
  first: COOP_STAGES[0],
  interested: '有意向', // 发来 TikTok 主页 / @用户名 → 写 TK 账号，从 first 推进到这里
  shipped: '已寄样', // 处在这个阶段时收到「收货」关键词 → received
  received: '已收货',
  video: '视频已发布', // 发来 TikTok 视频链接 → 写视频链接，推进到这里，等我审核
  done: '已完成', // 视频审核通过 → 推进到这里
});

/** 阶段是停止跟进的阶段（已成交 / 已流失），或合作阶段是停止跟进的阶段（已完成 / 不感兴趣 / 不符合要求）：不再跟进。 */
export function isFollowUpStopped(record) {
  const c = String(record?.合作阶段 ?? '').trim();
  if (c && (COOP.stop.includes(c) || c === COOP.refused)) return true;
  return STOP_STAGES.includes(normalizeStage(record?.阶段));
}

/** 内置状态（下拉框里的选项）。 */
export const STATUS_LIST = Object.freeze(Object.values(STATUS));

// 旧版本的状态名、常见写法 → 现在的状态
const ALIASES = {
  待发送: STATUS.PENDING,
  未建连: STATUS.PENDING,
  已发送: STATUS.SENT,
  已回复: STATUS.REPLIED,
  失败: STATUS.FAILED,
  已结束: STATUS.ENDED_NO_REPLY,
  拒绝: STATUS.REFUSED,
};

// 比较时忽略空格和中间的点（· ・ • ‧ . 。），不区分大小写
const keyOf = (s) => String(s).replace(/[\s·・•‧.。\-－—–_]/g, '').toLowerCase();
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

const NOT_CONTACTED = [STATUS.PENDING, STATUS.SENDING, STATUS.NOT_REGISTERED, STATUS.FAILED, STATUS.SKIPPED];

/** 已经建联过（已建联、待跟进、已回复、已结束、已拒绝，以及所有自定义状态）。同号码的「未建联」记录会自动跳过。 */
export function isContacted(status) {
  return !NOT_CONTACTED.includes(status);
}

/** 收到客户回复时，这些状态会改为「主动联系·等待Amazon主页」；自定义状态是你手动判断的，不会被覆盖。 */
export const REPLY_UPDATABLE = Object.freeze([STATUS.PENDING, STATUS.SENT, STATUS.FAILED, STATUS.SKIPPED, STATUS.FOLLOW_UP, STATUS.ENDED_NO_REPLY]);
