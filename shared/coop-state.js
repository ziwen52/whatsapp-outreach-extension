// 达人合作的运行状态，存在 chrome.storage.local 的 coop_state 键（所有写入经过 shared/storage.js 的锁）：
// {
//   takeover:   { 号码: { since, until（0 = 永久）, column（是否写进了数据表「人工跟进」列） } }  —— 人工接管（这段时间不通知）
//   actions:    [最近动作：{ id, at, phone, name, kind: 'stage' | 'reply' | 'takeover' | 'review', label, prev, next, undone }]
//   pluginSends:{ 号码: [{ text, kind: 'text' | 'image', at }] }  —— 插件刚发出（或正要发出）的消息，用来区分「我手动发的」
//   notified:   { 通知 key: 时间 }  —— 桌面通知去重
//   stageAt:    { 号码: { stage, at } }  —— 最近一次通过插件改合作阶段的时间（「待我审核」的等待时间、报表的平均等待）（v0.15.0）
//   receipt:    { 号码: { orderedAt, days, sent, next, dueAt } }  —— 下单后问收货的提醒（shared/flow.js 的 planReceipt / receiptTick）
//   reviewAt:   { 号码: { 审核列名: 变成待审核的时间 } }  —— 三项资料的等待时间（「待我审核」、报表的平均等待）（v0.18.0）
//   readyNotified: { 号码: 时间 }  —— 「资料齐了」已经提醒过（v0.18.0）
// }
import { KEYS, get, update } from './storage.js';
import { REVIEW } from '../datasource/schema.js';

// revisit（v0.17.0）：号码 → { at, due, days, stage（设定时、应用完建议之后的合作阶段）, name, notified }，AI 建议的回访提醒
const DEFAULT = Object.freeze({ takeover: {}, actions: [], pluginSends: {}, notified: {}, stageAt: {}, receipt: {}, revisit: {}, reviewAt: {}, readyNotified: {} });
/** v0.14.0 删掉的字段（停留提醒、回复后跟进），升级时清掉（background/migrate.js）。 */
export const REMOVED_COOP_FIELDS = Object.freeze(['stageSince', 'lastOut', 'replyFollow']);
export const ACTIONS_LIMIT = 40;
const PLUGIN_SEND_TTL_MS = 40 * 60_000; // 人工确认模式下最多等 30 分钟按回车

function normalize(raw) {
  const s = { ...DEFAULT, ...(raw || {}) };
  for (const k of REMOVED_COOP_FIELDS) delete s[k];
  for (const k of Object.keys(DEFAULT)) if (!s[k] || typeof s[k] !== 'object') s[k] = Array.isArray(DEFAULT[k]) ? [] : {};
  return s;
}

export async function getCoopState() {
  return normalize(await get(KEYS.COOP_STATE, null));
}

/** 读-改-写：fn(state) 返回要合并的部分（可以返回 { result } 之外的字段），本函数返回 fn 的 result。 */
export function patchCoopState(fn) {
  return update(KEYS.COOP_STATE, null, async (raw) => {
    const s = normalize(raw);
    const { result, ...partial } = (await fn(s)) || {};
    return { value: { ...s, ...partial }, result };
  });
}

const normText = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** 记下插件正要发出的一条消息（文字或图片），自己发出的消息回报时据此判断是不是插件发的。 */
export function notePluginSend(phone, text, kind = 'text') {
  if (!phone) return Promise.resolve();
  const at = Date.now();
  return patchCoopState((s) => {
    const list = (s.pluginSends[phone] || []).filter((x) => at - x.at < PLUGIN_SEND_TTL_MS);
    list.push({ text: kind === 'text' ? normText(text) : '', kind, at });
    const pluginSends = { ...s.pluginSends, [phone]: list.slice(-20) };
    // 顺便清掉过期的
    for (const [p, l] of Object.entries(pluginSends)) if (!l.some((x) => at - x.at < PLUGIN_SEND_TTL_MS)) delete pluginSends[p];
    return { pluginSends };
  });
}

/** 这条自己发出的消息是插件发的吗？是的话消耗掉这条记录（同一条不会被认两次）。 */
export function consumePluginEcho(phone, text, type) {
  const now = Date.now();
  const isImage = type && type !== 'chat' && !normText(text);
  return patchCoopState((s) => {
    const list = (s.pluginSends[phone] || []).filter((x) => now - x.at < PLUGIN_SEND_TTL_MS);
    const want = normText(text);
    let i = list.findIndex((x) => (isImage ? x.kind === 'image' : x.kind === 'text' && x.text === want));
    // 图片带了说明文字：按图片认
    if (i < 0 && type && type !== 'chat') i = list.findIndex((x) => x.kind === 'image');
    if (i < 0) return { result: false };
    list.splice(i, 1);
    return { pluginSends: { ...s.pluginSends, [phone]: list }, result: true };
  });
}

/** 加一条「最近动作」，返回它的 id。 */
export function addAction(entry) {
  const id = `a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  return patchCoopState((s) => ({ actions: [{ id, at: Date.now(), undone: false, ...entry }, ...s.actions].slice(0, ACTIONS_LIMIT), result: id }));
}

const pad = (n) => String(n).padStart(2, '0');

/** 数据表「人工跟进」列的文字。 */
export function takeoverText(until) {
  if (!until) return '人工跟进中（永久）';
  const d = new Date(until);
  return `人工跟进中（至 ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}）`;
}

/**
 * 审核列变了（v0.18.0）：变成「待审核」记下时间；从「待审核」变走返回等了多久（毫秒），否则 undefined。
 */
export function noteReviewChange(phone, column, from, to, at = Date.now()) {
  if (!phone || from === to) return Promise.resolve(undefined);
  return patchCoopState((s) => {
    const mine = { ...(s.reviewAt[phone] || {}) };
    const started = mine[column];
    let waitMs;
    if (from === REVIEW.PENDING && Number.isFinite(started)) waitMs = Math.max(0, at - started);
    if (to === REVIEW.PENDING) mine[column] = at;
    else delete mine[column];
    const reviewAt = { ...s.reviewAt };
    if (Object.keys(mine).length) reviewAt[phone] = mine;
    else delete reviewAt[phone];
    return { reviewAt, result: waitMs };
  });
}

/** 记下这个号码进入某个合作阶段的时间，返回之前的记录（{ stage, at } 或 null）。 */
export function noteStageEntered(phone, stage, at = Date.now()) {
  if (!phone) return Promise.resolve(null);
  return patchCoopState((s) => {
    const prev = s.stageAt[phone] || null;
    const stageAt = { ...s.stageAt };
    if (stage) stageAt[phone] = { stage, at };
    else delete stageAt[phone];
    return { stageAt, result: prev };
  });
}

/** 设置或取消（entry 为 null）一个号码的问收货提醒。 */
export function setReceipt(phone, entry) {
  if (!phone) return Promise.resolve();
  return patchCoopState((s) => {
    const receipt = { ...s.receipt };
    if (entry) receipt[phone] = entry;
    else if (receipt[phone]) delete receipt[phone];
    else return {};
    return { receipt };
  });
}
