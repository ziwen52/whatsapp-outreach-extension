// 达人合作的运行状态，存在 chrome.storage.local 的 coop_state 键（所有写入经过 shared/storage.js 的锁）：
// {
//   takeover:   { 号码: { since, until（0 = 永久）, column（是否写进了数据表「人工跟进」列） } }  —— 人工接管，暂停自动回复
//   actions:    [最近动作：{ id, at, phone, name, kind: 'stage' | 'reply' | 'takeover' | 'review' | 'nudge', label, prev, next, undone }]
//   pluginSends:{ 号码: [{ text, kind: 'text' | 'image', at }] }  —— 插件刚发出（或正要发出）的消息，用来区分「我手动发的」
//   stageSince: { 号码: { stage, since, nudges, lastNudgeAt, nextTryAt, notified } }  —— 进入当前合作阶段的时间、停留提醒次数
//   notified:   { 通知 key: 时间 }  —— 桌面通知去重
//   lastOut:    { 号码: 时间 }  —— 我（或插件）最后一次发给这位达人消息的时间（回复后跟进用）
//   replyFollow:{ 号码: { anchor, count, lastAt, nextTryAt, notified, seenIncomingAt } }  —— 回复后跟进：
//               anchor = 达人最后一条消息的时间（变了次数就清零），count 已发次数，lastAt 上次发的时间，
//               nextTryAt 推迟到的时间，seenIncomingAt 跟进前读聊天记录发现的达人消息时间
// }
import { KEYS, get, update } from './storage.js';

const DEFAULT = Object.freeze({ takeover: {}, actions: [], pluginSends: {}, stageSince: {}, notified: {}, lastOut: {}, replyFollow: {} });
export const ACTIONS_LIMIT = 40;
const PLUGIN_SEND_TTL_MS = 40 * 60_000; // 人工确认模式下最多等 30 分钟按回车

function normalize(raw) {
  const s = { ...DEFAULT, ...(raw || {}) };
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

/** 记下我（或插件）发给这位达人消息的时间（回复后跟进用）。 */
export function noteOutgoing(phone, at = Date.now()) {
  if (!phone) return Promise.resolve();
  return patchCoopState((s) => ((s.lastOut[phone] || 0) >= at ? {} : { lastOut: { ...s.lastOut, [phone]: at } }));
}

/** 改回复后跟进的状态：fn(旧值或 {}) 返回新值。 */
export function patchReplyFollow(phone, fn) {
  if (!phone) return Promise.resolve();
  return patchCoopState((s) => ({ replyFollow: { ...s.replyFollow, [phone]: { ...(s.replyFollow[phone] || {}), ...fn(s.replyFollow[phone] || {}) } } }));
}

/** 合作阶段变了：从现在开始算停留时间，停留提醒次数清零。 */
export function noteStageChange(phone, stage, at = Date.now()) {
  if (!phone) return Promise.resolve();
  return patchCoopState((s) => ({ stageSince: { ...s.stageSince, [phone]: { stage: String(stage ?? ''), since: at, nudges: 0, lastNudgeAt: 0, nextTryAt: 0, notified: false } } }));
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
