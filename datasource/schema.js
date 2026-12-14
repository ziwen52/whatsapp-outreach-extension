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
  '意向', // 高 / 中 / 低 / 未判断（空也算未判断），选项可在设置里自定义（intentOptions）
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
  '合作阶段', // 见 FLOW_STAGES / FLOW_END_STAGES（v0.15.0 起是固定流程）
  '来源', // 开场白 / 主动联系（v0.15.0）
  '亚马逊主页', // 达人的亚马逊店铺 / 个人主页链接（v0.15.0）
  '合作政策', // 资料审核通过时填写（v0.15.0）
  '审核备注', // 审核不通过、退回的原因（v0.15.0）
  '主页审核', // 亚马逊主页 / TK 账号：未提供 / 待审核 / 已通过 / 退回（v0.18.0，三项资料不分先后）
  '视频审核', // 验证视频：同上
  '报名审核', // 报名表：同上
  '下单时间', // 改成「已下单」时自动填（v0.15.0）
  '收货时间', // 改成「已收货」时自动填（v0.15.0）
  '款式/颜色',
  '收件地址', // 只写「城市, 国家」；完整地址加密存在本机（shared/address.js）
  '物流单号',
  '视频链接', // TikTok 发布的视频（v0.15.0 起不在流程里使用，先保留）
  '视频审核结果', // 同上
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
  REFUSED: '已拒绝', // 对方回复了拒绝词（v0.15.0 起不再自动拉黑；合作阶段改「不感兴趣」），不再跟进
});

/** 来源列的值。 */
export const SOURCE = Object.freeze({ OPENER: '开场白', INBOUND: '主动联系' });

/**
 * 达人合作流程（「合作阶段」列，固定，不能自定义；v0.18.0 起三项资料不分先后，不再有审核关卡阶段）。每个阶段的属性：
 * - gate：关卡（v0.18.0 起没有关卡阶段，审核看「主页审核」「视频审核」「报名审核」三列）；
 * - talker：谁来聊，'ai'（v0.16 起 AI 可以回复）/ 'human'（只有我）；
 * - stopFollowUp：开场白之后的 N 轮跟进停止。
 */
export const FLOW = Object.freeze([
  { name: '已建联', gate: false, talker: 'ai', stopFollowUp: false },
  { name: '收集资料', gate: false, talker: 'ai', stopFollowUp: false }, // 亚马逊主页、验证视频、报名表，先给哪个都行
  { name: '人工讲解', gate: false, talker: 'human', stopFollowUp: true }, // 我决定什么时候开始讲解产品
  { name: '已下单', gate: false, talker: 'ai', stopFollowUp: true },
  { name: '已收货', gate: false, talker: 'ai', stopFollowUp: true },
].map(Object.freeze));
/** 结束状态：不感兴趣（停止跟进，不拉黑）、不符合要求（只标记）、骗子（加入黑名单）。 */
export const FLOW_END = Object.freeze([
  { name: '不感兴趣', gate: false, talker: 'human', stopFollowUp: true, end: true },
  { name: '不符合要求', gate: false, talker: 'human', stopFollowUp: true, end: true },
  { name: '骗子', gate: false, talker: 'human', stopFollowUp: true, end: true, blacklist: true },
].map(Object.freeze));
export const FLOW_STAGES = Object.freeze(FLOW.map((x) => x.name));
export const FLOW_END_STAGES = Object.freeze(FLOW_END.map((x) => x.name));
const STAGE_INFO = new Map([...FLOW, ...FLOW_END].map((x) => [x.name, x]));

/** 阶段的属性；不认识的阶段（旧数据、手填的）返回 null。 */
export function stageInfo(name) {
  return STAGE_INFO.get(String(name ?? '').trim()) || null;
}

/**
 * 合作阶段的常量。代码里一律用这些名字，不要写死阶段文字。
 * all：全部（下拉框、话术的「适用阶段」用）；gates：三个关卡；stop：停止跟进的阶段。
 */
export const COOP = Object.freeze({
  stages: FLOW_STAGES,
  endStages: FLOW_END_STAGES,
  all: Object.freeze([...FLOW_STAGES, ...FLOW_END_STAGES]),
  gates: Object.freeze([...FLOW, ...FLOW_END].filter((x) => x.gate).map((x) => x.name)),
  stop: Object.freeze([...FLOW, ...FLOW_END].filter((x) => x.stopFollowUp).map((x) => x.name)),
  first: '已建联', // 第一次发出开场白
  collect: '收集资料', // 亚马逊主页、验证视频、报名表三项不分先后；主动联系的新号码也从这里开始
  manual: '人工讲解', // 永久人工：AI 不回复，离开这个阶段自动解除
  ordered: '已下单',
  received: '已收货',
  notInterested: '不感兴趣',
  refused: '不感兴趣', // 回复了拒绝词 → 这个阶段（不拉黑）
  unqualified: '不符合要求',
  scam: '骗子', // 加入黑名单
});

/** 合作阶段的兼容名（v0.14 以前、CLAUDE.md 旧版本里的写法）。 */
export const COOP_STAGES = FLOW_STAGES;
export const COOP_END_STAGES = FLOW_END_STAGES;
export const COOP_STOP = COOP.stop;
export const COOP_REFUSED = COOP.refused;

/** v0.15.0 迁移的旧合作阶段 → 新流程。 */
export const V015_STAGE_MAP = Object.freeze({
  有意向: '收集资料',
  已确认: '人工讲解',
  待寄样: '人工讲解',
  已寄样: '已下单',
  视频已发布: '已收货',
  已完成: '已收货',
});

/** 旧合作阶段 → 新流程（v0.15.0 的 + v0.18.0 删掉的五个审核阶段都并进收集资料）。表里没有的值（自定义过的、已经是新名字的）不动。 */
export const OLD_STAGE_MAP = Object.freeze({
  ...V015_STAGE_MAP,
  资料待审核: '收集资料',
  待验证视频: '收集资料',
  视频待审核: '收集资料',
  待填报名: '收集资料',
  报名待确认: '收集资料',
});

/** v0.18.0 删掉的阶段。 */
export const REMOVED_STAGES_V018 = Object.freeze(['资料待审核', '待验证视频', '视频待审核', '待填报名', '报名待确认']);

// ---------- 三项资料（v0.18.0）----------

/** 三项资料的审核列。 */
export const REVIEW_COL = Object.freeze({ profile: '主页审核', video: '视频审核', signup: '报名审核' });
export const REVIEW_KEYS = Object.freeze(['profile', 'video', 'signup']);
export const REVIEW_COLUMNS = Object.freeze(REVIEW_KEYS.map((k) => REVIEW_COL[k]));
/** 三项资料的名字（界面上用）。 */
export const REVIEW_LABEL = Object.freeze({ profile: '主页', video: '视频', signup: '报名' });
/** 审核列的取值；空也算「未提供」。 */
export const REVIEW = Object.freeze({ NONE: '未提供', PENDING: '待审核', PASSED: '已通过', BACK: '退回' });
export const REVIEW_VALUES = Object.freeze([REVIEW.NONE, REVIEW.PENDING, REVIEW.PASSED, REVIEW.BACK]);

/** 这一项资料现在的审核状态（空、不认识的写法 → 未提供）。key：profile / video / signup。 */
export function reviewOf(record, key) {
  const v = String(record?.[REVIEW_COL[key]] ?? '').trim();
  return REVIEW_VALUES.includes(v) ? v : REVIEW.NONE;
}

/** 删掉的阶段 → 三项资料的状态（v0.18.0 迁移；飞书表格还没写回时读出来也按这个补上）。 */
export const V018_REVIEW_MAP = Object.freeze({
  资料待审核: { profile: REVIEW.PENDING },
  待验证视频: { profile: REVIEW.PASSED },
  视频待审核: { profile: REVIEW.PASSED, video: REVIEW.PENDING },
  待填报名: { profile: REVIEW.PASSED, video: REVIEW.PASSED },
  报名待确认: { profile: REVIEW.PASSED, video: REVIEW.PASSED, signup: REVIEW.PENDING },
});

/** 旧阶段要补上的审核列（只补表里是空的）：{ 主页审核: '已通过', … }。 */
export function v018ReviewFields(record) {
  const map = V018_REVIEW_MAP[String(record?.合作阶段 ?? '').trim()];
  if (!map) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) if (!String(record[REVIEW_COL[k]] ?? '').trim()) out[REVIEW_COL[k]] = v;
  return out;
}

/** 读到的合作阶段：旧名字换成新流程里的名字（飞书表格还没写回时，界面照样显示新名字）。 */
export function mapOldStage(value) {
  const v = String(value ?? '').trim();
  return OLD_STAGE_MAP[v] || v;
}

/** 谁改的阶段：me 我（手动、审核）/ ai（v0.16）/ rule 插件的规则 / ai-init AI 补判（v0.18.0，只能从空阶段出发，我确认后才写）。 */
export const BY = Object.freeze({ ME: 'me', AI: 'ai', RULE: 'rule', AI_INIT: 'ai-init' });
const ACTIVE = '*'; // 任意推进中阶段

/** AI 只能做这些阶段变化（from → to；'*' = 任意推进中阶段）。三项资料的审核 AI 不能改成已通过（v0.18.0）。 */
export const AI_STAGE_TRANSITIONS = Object.freeze([
  ['已建联', '收集资料'],
  ['已下单', '已收货'],
  [ACTIVE, '不感兴趣'],
].map(Object.freeze));

/** 插件规则能做的阶段变化（'' = 空）。拒绝词也走规则：任意推进中阶段 → 不感兴趣。 */
export const RULE_STAGE_TRANSITIONS = Object.freeze([
  ['', '已建联'], // 第一次发出开场白
  ['', '收集资料'], // 主动联系的新号码（建档时直接写入，这里兜底）
  ['已建联', '收集资料'], // 发来亚马逊 / TK 链接或视频（v0.18.0：资料交给我审核，阶段留在收集资料）
  [ACTIVE, '不感兴趣'], // 回复了拒绝词
].map(Object.freeze));

const matches = (list, from, to) => list.some(([f, t]) => t === to && (f === from || (f === ACTIVE && FLOW_STAGES.includes(from))));

/** AI 补判（ai-init）能写的阶段：只能从空阶段出发，流程里任意阶段和结束状态，骗子除外（AI 不拉黑）。 */
export const AI_INIT_TARGETS = Object.freeze([...FLOW_STAGES, ...FLOW_END_STAGES].filter((s) => !STAGE_INFO.get(s)?.blacklist));

/**
 * 这次阶段变化允许吗？返回 { ok: true } 或 { ok: false, reason }。
 * 我（me）可以改成任何流程里的阶段或清空；ai、rule 只能做上面列出的变化；ai-init 只能从空阶段改成 AI_INIT_TARGETS。改成一样的值算允许（什么都不做）。
 */
export function canChangeStage(from, to, by) {
  const f = String(from ?? '').trim();
  const t = String(to ?? '').trim();
  if (f === t) return { ok: true };
  if (t && !STAGE_INFO.has(t)) return { ok: false, reason: `「${t}」不是合作流程里的阶段` };
  if (by === BY.ME) return { ok: true };
  if (by === BY.AI) return matches(AI_STAGE_TRANSITIONS, f, t) ? { ok: true } : { ok: false, reason: `AI 不能把合作阶段从「${f || '空'}」改成「${t || '空'}」` };
  if (by === BY.RULE) return matches(RULE_STAGE_TRANSITIONS, f, t) ? { ok: true } : { ok: false, reason: `规则不能把合作阶段从「${f || '空'}」改成「${t || '空'}」` };
  if (by === BY.AI_INIT) {
    if (f) return { ok: false, reason: `AI 补判只能从空的合作阶段出发（现在是「${f}」）` };
    return AI_INIT_TARGETS.includes(t) ? { ok: true } : { ok: false, reason: `AI 补判不能把合作阶段改成「${t || '空'}」` };
  }
  return { ok: false, reason: `不认识的修改来源：${by}` };
}

/** 客户意向（「意向」列）。空也算「未判断」。选项可在设置里自定义（intentOptions）。 */
export const INTENT_UNKNOWN = '未判断';
export const INTENT_LIST = Object.freeze(['高', '中', '低']);

/** 意向：空 → 未判断；其他原样（去掉首尾空白）。 */
export function normalizeIntent(value) {
  return String(value ?? '').trim() || INTENT_UNKNOWN;
}

/** 意向选项（从高到低，排序用），最后固定加「未判断」。settings.intentOptions 没设过就用默认的高 / 中 / 低。 */
export function intentOptions(settings) {
  const list = Array.isArray(settings?.intentOptions) ? settings.intentOptions : INTENT_LIST;
  const clean = [...new Set(list.map((x) => String(x ?? '').trim()).filter((x) => x && x !== INTENT_UNKNOWN))];
  return [...clean, INTENT_UNKNOWN];
}

/** 视频审核结果的常用选项（也可以写别的）。v0.15.0 起不在流程里使用。 */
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

/** 阶段是已成交 / 已流失，或合作阶段是停止跟进的阶段：不再跟进。 */
export function isFollowUpStopped(record) {
  const c = mapOldStage(record?.合作阶段);
  if (c && COOP.stop.includes(c)) return true;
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
