// 收到达人消息（v0.14.0 起不自动回复；v0.15.0 加了合作流程的识别规则）。
//
// 收到对方新消息时：去重 → 不在数据表里的号码自动建档（来源「主动联系」，合作阶段「收集资料」，设置 autoCreateInbound）
//   → 回复识别（数据表里这个号码的记录改为「主动联系·等待Amazon主页」，写「最后回复时间」「最后客户消息」；
//   只改 未建联 / 已建联·等待回复 / 发送失败 / 跳过 / 待跟进 / 已结束-无回复；「发送中」和自定义状态只写时间）
//   → 拒绝词（状态「已拒绝」+ 合作阶段「不感兴趣」，不拉黑）/ 黑名单：到此为止
//   → 识别规则（shared/flow.js 的 readIncoming）：亚马逊主页、TK 账号写进空列或替换不如它可信的（一样可信的存成「新值」待我选），
//     已建联 / 收集资料时：亚马逊 / TK 链接 → 主页审核待审核，视频消息 → 视频审核待审核（v0.18.0，三项资料不分先后；已通过的不改），
//     已建联的改成收集资料，都通知我；识别结果和最近 20 条链接存在 contacts[号码].signals（不存消息原文）
//   同一达人 2 分钟内连着发的几条只弹一次通知（收到资料的通知替换前面那条）
//   → 人工接管中就不打扰，否则弹桌面通知让我处理；联系人的第一次回复时间、最后一条消息时间记在 autoreply_state。
// 我手动发了消息 → 人工接管（background/coop.js 的 onOutgoing）。
//
// 发送队列（queueReply / processDue / sendImages，每小时和每人每天上限、随机等待、run_state.blocked 检查、DOM 驱动等队列空闲）
// 保留但 v0.14.0 暂时没有调用方：v0.15 的 AI 回复（MiniMax 按规则生成回复）会复用。
//
// 状态存在 chrome.storage.local 的 autoreply_state 键：
//   { contacts: { 号码: { firstReplyAt, lastIncomingAt, rules: { 话术id: 回复时间 | 'pending' }, replyTimes,
//                         signals: { amazon: { value, at }, tk: { value, at }, video: { at }, pending: { 列名: { value, at } }, links: [{ url, at }] } } },
//     pending: [待发送的回复], sentLog: [最近一小时的发送时间], recent: [最近 10 条记录], seenIds: [] }
import * as ds from '../datasource/index.js';
import { STATUS, REPLY_UPDATABLE, COOP, SOURCE, BY, FLOW_STAGES, stageInfo, mapOldStage, REVIEW_COL, REVIEW_KEYS, REVIEW_LABEL } from '../datasource/index.js';
import { readIncoming, shouldCreateRecord, formatTime } from '../shared/flow.js';
import { onlyLinks, isUserMessage } from '../shared/coop-detect.js';
import { matchRefusal, lastMessageText, parseDateTime } from '../shared/followup.js';
import { logEvent, firstContactAt, EVENT } from '../shared/events.js';
import { blacklistSet } from '../shared/blacklist.js';
import { cleanPhone, validatePhone, asPhone } from '../shared/phone.js';
import { KEYS, get, update, withLock, getSettings } from '../shared/storage.js';
import { getImage } from '../shared/images.js';
import { notePluginSend, addAction, noteStageEntered } from '../shared/coop-state.js';
import { withTimeout } from '../content/drivers/common.js';
import { getRunState, runExclusive } from './queue.js';
import * as coop from './coop.js';
import * as aiReply from './ai-reply.js';
import { AI_SKIP, aiStatusText, stageNotAi } from '../shared/ai-reply.js';
import * as scheduler from './scheduler.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('自动回复');

export const ALARM_AUTOREPLY = 'wa-outreach:autoreply';
const LOCK = 'wa-outreach:autoreply';
const VIA_LABEL = { 'ai-draft': '我确认发送' }; // AI 回复的来源说明（「最近动作」里显示）
const NOTIFY_MS = 10 * 60_000; // 同一达人「发来消息」的通知 10 分钟内只弹一次
const MERGE_MS = 2 * 60_000; // 同一达人 2 分钟内连着发的几条合并成一次通知
const LINKS_MAX = 30; // 每个号码记住最近多少条链接（「待我审核」资料卡片用）
const HOUR_MS = 3600_000;
const RECENT_LIMIT = 10;
const SEEN_LIMIT = 300;
const DOM_BUSY_RETRY_MS = 60_000;
const DOM_BUSY_MAX_TRIES = 10;
const WA_URL_PATTERN = 'https://web.whatsapp.com/*';

const DEFAULT_STATE = Object.freeze({
  contacts: {},
  pending: [],
  sentLog: [],
  recent: [],
  seenIds: [],
  unknown: [], // 认不出号码的 @lid 对话：[{ chatId, name, text（截断 200 字）, msgType, at, id }]，等我在「待我审核」里关联
  listen: { startedAt: 0, lastEventAt: 0, warning: 0 }, // 新消息监听：开始时间、最近一次收到事件、疑似收不到的提醒时间
  lidBackfillAt: 0, // 上次补查 lid 的时间（一小时最多一次）
});
const UNKNOWN_MAX = 20;
const LID_MAP_MAX = 5000;
const LID_BACKFILL_MAX = 20; // 补查最近联系过的多少个号码
const VIA_TEXT = { 'c.us': '', page: '本页面查号码时记下的 lid', getPnLidEntry: 'WhatsApp 的 lid 缓存', contact: '联系人资料', lid_map: '插件记下的 lid 对照表' };

const serial = (fn) => withLock(LOCK, fn);

function pad(n) {
  return String(n).padStart(2, '0');
}
function formatDateTime(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalize(raw) {
  const s = { ...DEFAULT_STATE, ...(raw || {}) };
  delete s.domUnread; // v0.14.0 删掉的 DOM 未读数
  const cutoff = Date.now() - HOUR_MS;
  s.sentLog = (s.sentLog || []).filter((t) => t > cutoff);
  return s;
}

export async function getAutoReplyState() {
  return normalize(await get(KEYS.AUTOREPLY_STATE, null));
}

function patchState(fn) {
  return update(KEYS.AUTOREPLY_STATE, null, (raw) => {
    const s = normalize(raw);
    const value = { ...s, ...fn(s) };
    return { value, result: value };
  });
}

/** 「给 AI 的备注」（v0.18.1）：每位达人一条，存在本地 contacts[号码].aiNote，之后这位达人的所有 AI 调用都带上。 */
export async function getAiNote(phone) {
  return String((await getAutoReplyState()).contacts[phone]?.aiNote ?? '');
}

/** 改 / 清空备注（空 = 清空）。返回保存后的备注。 */
export function setAiNote(phone, note, max = 500) {
  const text = String(note ?? '').trim();
  if (text.length > max) return Promise.reject(new Error(`备注最多 ${max} 个字`));
  return serial(async () => {
    await patchState((s) => ({
      contacts: contactWith(s, phone, (c) => {
        const next = { ...c };
        if (text) next.aiNote = text;
        else delete next.aiNote;
        return next;
      }),
    }));
    return text;
  });
}

function withRecent(list, entry) {
  return [{ at: formatDateTime(), ...entry }, ...list].slice(0, RECENT_LIMIT);
}

function contactWith(s, phone, change) {
  const { recentTexts, history, ...c } = s.contacts[phone] || { firstReplyAt: 0, lastIncomingAt: 0, rules: {} }; // recentTexts / history：v0.14.0 删掉的关键词合并、AI 历史
  return { ...s.contacts, [phone]: change({ ...c, rules: { ...(c.rules || {}) }, replyTimes: [...(c.replyTimes || [])] }) };
}

const startOfToday = () => new Date().setHours(0, 0, 0, 0);
/** 今天已经自动回复这个达人几次。 */
const repliesToday = (contact) => (contact?.replyTimes || []).filter((t) => t >= startOfToday()).length;
const randomMs = (min, max) => Math.round((Number(min) + (Number(max) - Number(min)) * Math.random()) * 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Blob → base64（发图片给页面用；消息里不能直接传 Blob）。 */
async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function scheduleProcessing() {
  const s = await getAutoReplyState();
  if (!s.pending.length) {
    await chrome.alarms.clear(ALARM_AUTOREPLY);
    return;
  }
  const at = Math.min(...s.pending.map((p) => p.dueAt));
  await scheduler.scheduleAlarm(ALARM_AUTOREPLY, at, () => processDue().catch((err) => log.error(err)));
}

// ---------- 收到新消息 ----------

/**
 * 回复识别：更新数据表里这个号码的记录（records 是这个号码的全部记录）。
 * 拒绝词：状态「已拒绝」、不再跟进，合作阶段在流程里的改成「不感兴趣」（不拉黑，v0.15.0 起）。
 */
async function markReplied(phone, at, text, records) {
  const time = formatDateTime(new Date(at));
  const settings = await getSettings();
  const refusal = matchRefusal(text, settings.refusalKeywords);
  if (refusal && records.length) log.step('对方回复了拒绝词，标为已拒绝、不再跟进', { phone, result: refusal });
  for (const r of records) {
    const fields = { 最后回复时间: time, 最后客户消息: lastMessageText({ text }) };
    if (refusal && r.状态 !== STATUS.SENDING) {
      fields.状态 = STATUS.REFUSED;
      fields.下次跟进时间 = '';
      fields.失败原因 = `对方回复了拒绝词「${refusal}」`;
    } else if (REPLY_UPDATABLE.includes(r.状态)) {
      fields.状态 = STATUS.REPLIED;
      fields.下次跟进时间 = '';
    }
    try {
      if (refusal && r.状态 !== STATUS.SENDING && FLOW_STAGES.includes(String(r.合作阶段 ?? '').trim())) {
        await ds.changeStage(r, COOP.refused, { by: BY.RULE, reason: `回复了拒绝词「${refusal}」`, fields });
      } else {
        await ds.updateRecord(r.id, fields);
      }
    } catch (err) {
      log.warn('写入回复状态失败', err.message);
    }
  }
  const when = Number.isFinite(at) ? at : Date.now();
  await logEvent({ type: EVENT.REPLY, phone, at: when, contacted: await wasContacted(phone, when, records) }, { oncePerDay: true });
  return refusal;
}

/** 主动联系的新号码：建档（来源「主动联系」，合作阶段「收集资料」，状态「主动联系·等待Amazon主页」）。返回新记录，失败返回 null。 */
async function createInboundRecord(phone, at) {
  try {
    const [record] = await ds.addRecords([
      { 手机号: phone, 状态: STATUS.REPLIED, 合作阶段: COOP.collect, 来源: SOURCE.INBOUND, 最后回复时间: formatTime(at) },
    ]);
    if (!record) return null;
    await noteStageEntered(phone, COOP.collect, at);
    await logEvent({ type: EVENT.CREATED, phone, to: COOP.collect });
    await addAction({ kind: 'stage', phone, name: phone, label: `主动联系的新号码，已建档（${COOP.collect}）` });
    log.step('主动联系的号码已建档', { phone, result: COOP.collect });
    return record;
  } catch (err) {
    log.warn('自动建档失败', err.message);
    return null;
  }
}

/**
 * 三项资料到了（v0.18.0，不分先后）：改审核列（待审核），阶段是已建联的改成收集资料，记「最近动作」（可撤销），通知我审核。
 * 收到消息、扫描聊天历史都用这里。reviews：{ 主页审核: '待审核', … }；advance：要改成的阶段（没有为空）。
 * 返回 { record（更新后的）, labels（['主页', '视频']，没改为空） }。
 */
export async function applyMaterials(record, phone, { reviews = {}, advance = '', reason = '', notify = true, fromHistory = false } = {}) {
  if (!record || (!Object.keys(reviews).length && !advance)) return { record, labels: [] };
  let current = record;
  try {
    const updated = advance
      ? await ds.changeStage(current, advance, { by: BY.RULE, reason: reason || '收到资料', fields: reviews })
      : await ds.updateRecord(current.id, reviews, { by: BY.RULE });
    current = { ...current, ...updated };
  } catch (err) {
    log.warn('改审核状态失败', err.message);
    return { record, labels: [] };
  }
  const labels = REVIEW_KEYS.filter((k) => Object.hasOwn(reviews, REVIEW_COL[k])).map((k) => REVIEW_LABEL[k]);
  const prev = Object.fromEntries(Object.keys(reviews).map((c) => [c, record[c] ?? '']));
  const next = { ...reviews };
  if (advance) {
    prev.合作阶段 = record.合作阶段 || '';
    next.合作阶段 = advance;
  }
  const who = record.客户名 || phone;
  const what = labels.length ? `${labels.join('、')}待审核` : '';
  await addAction({ kind: 'stage', phone, name: who, label: `${fromHistory ? '聊天记录里找到资料：' : ''}${[what, advance ? `${record.合作阶段 || '空'} → ${advance}` : ''].filter(Boolean).join('，')}`, prev, next });
  log.step(fromHistory ? '聊天记录里找到资料，等我审核' : '收到资料，等我审核', { phone, result: [what, advance].filter(Boolean).join('，') });
  if (notify && labels.length) {
    const title = fromHistory ? `${who} 的聊天记录里有${labels.join('、')}，请审核` : `${who} 发来了${labels.join('、')}，请审核`;
    await coop.notify(`review:${phone}:${labels.join('')}`, title, '在侧边栏「待办」→「待我审核」里看。', { group: phone, important: true });
  }
  return { record: current, labels };
}

/**
 * 识别规则：写亚马逊主页 / TK 账号（空列或更可信的直接写，一样可信的新值存起来待选），记住发来的链接，满足条件时推进到关卡并通知我。
 * 返回 { record（更新后的）, advanced（推进到的关卡，没有为空）, repeat（只是把已经识别过的链接又发了一遍） }。
 */
async function applySignals(record, phone, text, type, at) {
  const read = readIncoming(record, text, type);
  const { found } = read;
  const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
  // 同一个新值已经在等我选：不重复记录、不重复提示
  const known = (await getAutoReplyState()).contacts?.[phone]?.signals || {};
  for (const [col, value] of Object.entries(read.pending)) if (same(known.pending?.[col]?.value, value)) delete read.pending[col];
  const knownLinks = (known.links || []).map((l) => l.url.toLowerCase());
  const newLinks = found.links.filter((url) => !knownLinks.includes(url.toLowerCase()));
  const changed =
    newLinks.length > 0 ||
    (found.amazon && !same(known.amazon?.value, found.amazon)) ||
    (found.tk && !same(known.tk?.value, found.tk)) ||
    found.video ||
    Object.keys(read.pending).length > 0;
  if (changed) {
    await patchState((s) => ({
      contacts: contactWith(s, phone, (c) => {
        const sig = { ...(c.signals || {}), pending: { ...(c.signals?.pending || {}) } };
        if (found.amazon) sig.amazon = { value: found.amazon, at };
        if (found.tk) sig.tk = { value: found.tk, at };
        if (found.video) sig.video = { at };
        for (const [col, value] of Object.entries(read.pending)) sig.pending[col] = { value, at };
        if (newLinks.length) sig.links = [...(c.signals?.links || []), ...newLinks.map((url) => ({ url, at }))].slice(-LINKS_MAX);
        return { ...c, signals: sig };
      }),
    }));
  }
  const nothingNew = (found.links.length || found.tk) && !newLinks.length && !found.video && !Object.keys(read.fill).length && !Object.keys(read.pending).length;
  if (!record) return { record, advanced: '' };
  let current = record;
  if (Object.keys(read.fill).length) {
    try {
      const updated = await ds.updateRecord(record.id, read.fill);
      const skipped = updated?.skippedColumns || [];
      const wrote = Object.fromEntries(Object.entries(read.fill).filter(([k]) => !skipped.includes(k)));
      current = { ...record, ...wrote };
      if (Object.keys(wrote).length) {
        await addAction({ kind: 'stage', phone, name: record.客户名 || phone, label: `识别到${Object.keys(wrote).join('、')}，已填入`, prev: Object.fromEntries(Object.keys(wrote).map((k) => [k, record[k] ?? ''])), next: wrote });
        log.step('识别到达人资料，已填入', { phone, result: Object.keys(wrote).join('、') });
      }
    } catch (err) {
      log.warn('写入识别到的资料失败', err.message);
    }
  }
  if (Object.keys(read.pending).length) log.step('识别到和表里不一样的新值，等我选', { phone, result: Object.keys(read.pending).join('、') });
  if (newLinks.length) log.step('收到链接', { phone, result: `${newLinks.length} 条` });
  // 三项资料（v0.18.0）：只看消息里有没有亚马逊 / TK 链接、视频（不看列有没有写进去：飞书表格缺列也照样交给我审核）
  const { reviews, advance } = read;
  if (!Object.keys(reviews).length && !advance) return { record: current, labels: [], repeat: Boolean(nothingNew && onlyLinks(text)) };
  const res = await applyMaterials(current, phone, { reviews, advance, reason: found.video ? '收到视频消息' : '发来亚马逊 / TK 链接' });
  return { record: res.record, labels: res.labels };
}

/**
 * 扫描聊天历史（v0.18.0，background/history-scan.js）找到的链接和资料记进 contacts[号码].signals：
 * 链接带消息时间（不存消息原文），已经记过的不重复；亚马逊 / TK / 视频只在比记下的更新时更新时间。
 */
export function mergeHistorySignals(phone, { links = [], seen = {}, values = {} } = {}) {
  return patchState((s) => ({
    contacts: contactWith(s, phone, (c) => {
      const sig = { ...(c.signals || {}) };
      const known = new Set((sig.links || []).map((l) => l.url.toLowerCase()));
      const add = [];
      for (const l of links) {
        const k = String(l.url).toLowerCase();
        if (known.has(k)) continue;
        known.add(k);
        add.push({ url: l.url, at: l.at, history: true });
      }
      if (add.length) sig.links = [...(sig.links || []), ...add].sort((x, y) => (x.at || 0) - (y.at || 0)).slice(-LINKS_MAX);
      for (const key of ['amazon', 'tk']) if (seen[key] && seen[key] > (sig[key]?.at || 0)) sig[key] = { value: values[key] || sig[key]?.value || '', at: seen[key] };
      if (seen.video && seen.video > (sig.video?.at || 0)) sig.video = { at: seen.video };
      return { ...c, signals: sig };
    }),
  }));
}

/**
 * 这条消息之前插件有没有联系过这位客户（报表的回复率只算这些）：
 * 发送日志里有更早的发送，或数据表里的「发送时间」「上次发送时间」早于这条消息（兼容有日志之前发的）。
 */
async function wasContacted(phone, at, records) {
  const first = await firstContactAt(phone);
  if (first && first <= at) return true;
  return records.some((r) =>
    [r.发送时间, r.上次发送时间].map(parseDateTime).some((t) => Number.isFinite(t) && t <= at),
  );
}

/**
 * 「待我审核」里选新值：use 为真时把识别到的新值写进这一列（覆盖原来的），否则忽略；两种都把这条新值收起来。
 */
export function chooseValue({ phone, column, use }) {
  return serial(async () => {
    const state = await getAutoReplyState();
    const pending = state.contacts[phone]?.signals?.pending?.[column];
    if (!pending) throw new Error('这条新值已经处理过了');
    if (use) {
      if (!['亚马逊主页', 'TK 账号'].includes(column)) throw new Error('不认识的列');
      const record = (await ds.listAll()).find((r) => r.手机号 === phone);
      if (!record) throw new Error('数据表里找不到这位达人');
      const prev = record[column] ?? '';
      await ds.updateRecord(record.id, { [column]: pending.value }, { by: BY.ME });
      await addAction({ kind: 'stage', phone, name: record.客户名 || phone, label: `${column}换成新值`, prev: { [column]: prev }, next: { [column]: pending.value } });
      log.step('换成识别到的新值', { phone, result: column });
    }
    await patchState((s) => ({
      contacts: contactWith(s, phone, (c) => {
        const p = { ...(c.signals?.pending || {}) };
        delete p[column];
        return { ...c, signals: { ...(c.signals || {}), pending: p } };
      }),
    }));
    return {};
  });
}

// ---------- @lid 对话 → 号码 ----------

/** lid_map 里这个 @lid 对话对应的号码，没有返回空。 */
export async function lidLookup(chatId) {
  if (!/@lid$/.test(String(chatId))) return '';
  return asPhone((await get(KEYS.LID_MAP, {}))[chatId]?.phone);
}

async function saveLids(pairs) {
  if (!pairs.length) return;
  await update(KEYS.LID_MAP, {}, (map) => {
    const next = { ...(map || {}) };
    for (const { lid, phone } of pairs) next[lid] = { phone, at: Date.now() };
    const entries = Object.entries(next);
    const value = entries.length > LID_MAP_MAX ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, LID_MAP_MAX)) : next;
    return { value, result: null };
  });
}

/** 内容脚本报告：发开场白 / 跟进 / 查号码时 queryExists 有没有返回 lid。拿到就存进 lid_map。日志不记号码。 */
export async function onLid(tabId, { phone: raw = '', lid = '', exists = false } = {}) {
  const phone = asPhone(raw);
  if (!phone) return {};
  if (lid && /@lid$/.test(lid)) {
    await saveLids([{ lid, phone: String(phone) }]);
    log.step('查号码时拿到了 lid', { result: '已记进 lid 对照表，以后能认出这个人的 @lid 对话' });
  } else {
    log.step('查号码时没有拿到 lid', { result: exists ? 'queryExists 没有返回 lid' : '号码未注册 WhatsApp' });
  }
  return {};
}

/**
 * 补查 lid：@lid 对话认不出号码时，对最近联系过（数据表里有发送时间）、lid 对照表里还没有的号码各查一次（最多 20 个，一小时最多一次）。
 * 返回查到了几个 lid。
 */
async function backfillLids() {
  const state = await getAutoReplyState();
  if (Date.now() - (state.lidBackfillAt || 0) < HOUR_MS) return 0;
  await patchState(() => ({ lidBackfillAt: Date.now() }));
  const tab = await findWhatsAppTab();
  if (!tab) return 0;
  const known = new Set(Object.values(await get(KEYS.LID_MAP, {})).map((e) => e.phone));
  const sentAt = (r) => Math.max(...[r.上次发送时间, r.发送时间].map(parseDateTime).filter(Number.isFinite), 0);
  const phones = [...new Set((await ds.listAll()).filter((r) => sentAt(r) > 0 && !known.has(r.手机号)).sort((a, b) => sentAt(b) - sentAt(a)).map((r) => r.手机号))].slice(0, LID_BACKFILL_MAX);
  if (!phones.length) return 0;
  try {
    const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:resolveLids', phones }), 150_000, 'WhatsApp 页面没有响应');
    if (!res?.ok) throw new Error(res?.error || '页面没有返回结果');
    const found = (res.items || []).filter((i) => /@lid$/.test(i.lid || ''));
    await saveLids(found);
    log.step('补查 lid', { result: `查了 ${res.items.length} 个最近联系过的号码，${found.length} 个拿到了 lid` });
    return found.length;
  } catch (err) {
    log.warn('补查 lid 失败', err.message);
    return 0;
  }
}

/** 认不出号码的消息放进「未识别号码」，等我关联（同一个对话只留最新一条）。 */
async function addUnknown({ chatId, name, text, type, at, id }) {
  await patchState((s) => ({
    unknown: [{ chatId, name: String(name || '').slice(0, 60), text: String(text || '').slice(0, 200), msgType: type, at, id }, ...s.unknown.filter((u) => u.chatId !== chatId)].slice(0, UNKNOWN_MAX),
    recent: withRecent(s.recent, { phone: chatId || '未知', result: '未处理', detail: '无法识别对方号码，等我在「待我审核」里关联' }),
  }));
}

/** 「待我审核」里手动关联：这个 @lid 对话就是这个号码。记进 lid 对照表，再把存着的那条消息按这个号码处理一遍。 */
export async function linkLid({ chatId = '', phone = '' } = {}) {
  if (!/@lid$/.test(chatId)) throw new Error('不是 @lid 对话');
  const p = cleanPhone(phone);
  const bad = validatePhone(p);
  if (bad) throw new Error(bad);
  await saveLids([{ lid: chatId, phone: p }]);
  const u = (await getAutoReplyState()).unknown.find((x) => x.chatId === chatId);
  await patchState((s) => ({ unknown: s.unknown.filter((x) => x.chatId !== chatId) }));
  log.step('手动关联了号码', { phone: p, result: '以后这个 @lid 对话按这个号码处理' });
  if (u) await serial(() => handleIncoming({ id: `${u.id || chatId}#linked`, phone: p, via: 'lid_map', chatId, text: u.text, msgType: u.msgType, at: u.at, driver: 'wajs' }));
  return {};
}

/** 「未识别号码」里点忽略。 */
export async function ignoreUnknown({ chatId = '' } = {}) {
  await patchState((s) => ({ unknown: s.unknown.filter((x) => x.chatId !== chatId) }));
  return {};
}

/** 内容脚本报告新消息监听的状态：started（开始监听）/ suspect（10 分钟没收到事件、但未读数在增加）。 */
export async function onListen(tabId, { state = '' } = {}) {
  const now = Date.now();
  if (state === 'started') await patchState((s) => ({ listen: { ...s.listen, startedAt: now, warning: 0 } }));
  if (state === 'suspect') await patchState((s) => ({ listen: { ...s.listen, warning: s.listen.lastEventAt > s.listen.startedAt ? 0 : now } }));
  return {};
}

/** 内容脚本报告的新消息（只有对方发来的）。 */
export async function onIncoming(tabId, msg) {
  await serial(() => handleIncoming(msg));
  return {};
}

async function handleIncoming(msg) {
  {
    // msgType：WhatsApp 的消息类型（chat / image / video …）；msg.type 是消息名 'content:incoming'
    const { id = '', chatId = '', text = '', msgType: type = '', at = Date.now() } = msg;
    let phone = asPhone(msg.phone); // 不是纯数字的当作没认出号码
    let via = phone ? msg.via || '' : '';
    const state = await getAutoReplyState();
    if (id && state.seenIds.includes(id)) return {};
    await patchState((s) => ({
      seenIds: id ? [id, ...s.seenIds].slice(0, SEEN_LIMIT) : s.seenIds,
      listen: { ...s.listen, lastEventAt: Date.now(), warning: 0 },
    }));

    // 兜底（v0.18.1）：桥接脚本已经过滤了系统消息，旧页面里还没更新的桥接脚本可能漏过
    if (!isUserMessage({ type })) {
      log.step('忽略系统消息', { phone: phone || chatId, result: `类型 ${type}` });
      return {};
    }
    if (!phone && /@lid$/.test(chatId)) {
      phone = await lidLookup(chatId);
      if (phone) via = 'lid_map';
    }
    const from = VIA_TEXT[via] ? `，号码来自${VIA_TEXT[via]}` : '';
    log.step('收到新消息', { phone: phone || chatId, result: `驱动 ${msg.driver || '?'}，类型 ${type || '?'}${from}` });
    if (!phone && /@lid$/.test(chatId) && (await backfillLids())) {
      phone = await lidLookup(chatId);
      if (phone) log.step('补查到对方号码', { phone, result: '来自 lid 对照表' });
    }
    if (!phone) {
      log.step('无法识别对方号码', { phone: chatId, result: /@lid$/.test(chatId) ? '已放进「未识别号码」，等我在侧边栏关联' : '对话 ID 不对' });
      if (/@lid$/.test(chatId)) {
        await addUnknown({ chatId, name: msg.name, text, type, at, id });
        await coop.notify(`unknown:${chatId}`, `${msg.name || '有人'}发来消息，但认不出号码`, '在侧边栏「待我审核」→「未识别号码」里关联号码。', { throttleMs: NOTIFY_MS });
      } else {
        await patchState((s) => ({ recent: withRecent(s.recent, { phone: chatId || '未知', result: '未处理', detail: '无法识别对方号码' }) }));
      }
      return {};
    }

    const settings = await getSettings();
    const blacklisted = (await blacklistSet()).has(phone);
    let records = (await ds.listAll()).filter((r) => r.手机号 === phone);
    let created = false;
    if (shouldCreateRecord({ phone, chatId, exists: records.length > 0, blacklisted, enabled: settings.autoCreateInbound !== false })) {
      const rec = await createInboundRecord(phone, at);
      if (rec) {
        records = [rec];
        created = true;
      }
    }
    const refusal = await markReplied(phone, at, text, records);
    let record = records[0] || null;
    const name = record?.客户名 || '';
    // 记录客户的第一次回复时间、最后一条消息时间
    await patchState((s) => ({
      contacts: contactWith(s, phone, (c) => ({ ...c, firstReplyAt: c.firstReplyAt || at, lastIncomingAt: at })),
    }));
    if (record) await coop.revisitOnMessage(phone, record); // 设了回访的达人又主动发来消息：取消回访并通知我（v0.17.0）
    let aiNote = ''; // 侧边栏「最近」里的 AI 状态（AI 开着时才有）：「AI 2 分钟后判断」或「AI 不处理：原因」
    const note = (detail) => patchState((s) => ({ recent: withRecent(s.recent, { phone, name, result: '已识别', detail: aiNote ? `${detail}；${aiNote}` : detail }) }));

    // 回复了拒绝词（markReplied 已改成已拒绝 / 不感兴趣）或在黑名单里的号码：不再处理
    if (refusal || blacklisted) {
      aiNote = aiReply.skipEarly(phone, blacklisted ? AI_SKIP.BLACKLIST : stageNotAi(COOP.refused), settings);
      await note(refusal ? '回复了拒绝词，不再跟进' : '黑名单，不再联系');
      return {};
    }

    // 识别规则（v0.18.0，三项资料不分先后）：亚马逊 / TK 链接、视频消息 → 填表、审核列改待审核并通知我（AI 照常处理）
    const sig = await applySignals(record, phone, text, type, at);
    record = sig.record;
    // 只是把已经识别过的链接又发了一遍（对方常连发两次）：不再提示
    if (sig.repeat) {
      aiNote = aiReply.skipEarly(phone, AI_SKIP.REPEAT, settings);
      await note('重复发来已识别的链接，不再提示');
      return {};
    }

    // AI 判断：符合条件就排进 2 分钟合并等待（影子模式只写 AI 日志；草稿确认写草稿等我确认）。下面的通知照常
    const ai = await aiReply.onIncoming(phone, record, at, chatId);
    if (ai.aiEnabled) aiNote = aiStatusText(ai);
    if (sig.labels?.length) {
      await note(`收到${sig.labels.join('、')}，等我审核`); // 审核通知已经弹过
      return {};
    }

    // 人工接管中：我正在自己聊，不打扰；否则通知我处理
    if ((await coop.takeoverStatus(phone, record)).active) {
      await note('人工跟进中');
      return {};
    }
    if (record || !settings.autoReplyOnlyKnown) {
      const title = created ? `新号码 ${phone} 主动联系，已建档` : `${name || phone} 发来消息，需要你处理`;
      await coop.notify(`incoming:${phone}`, title, String(text).slice(0, 80), { throttleMs: NOTIFY_MS, group: phone, mergeMs: MERGE_MS });
    }
    await note(created ? '主动联系，已建档并通知我' : record ? '已通知我处理' : '数据表里没有这个号码');
    return {};
  }
}

/**
 * 把一条回复放进待发队列。v0.17.0 的 AI 草稿（我确认发送）用 manual；自动发送留给 v0.18。
 * 返回 null 表示已排队，否则返回没能排队的原因。
 * manual：我在侧边栏确认发送的——不受人工接管、自动回复开关和次数上限限制，马上发送（封禁状态仍然不发）。
 * draftId：AI 草稿的编号，发送结果报告给 aiReply.draftSendResult（成功才应用建议，失败草稿保留）。
 */
export function queueReply({ phone, chatId = '', name = '', ruleId = '', ruleLabel = '', text, images = [], stage = '', manual = false, via = '', draftId = '' }) {
  return serial(async () => {
    const settings = await getSettings();
    if ((await getRunState()).blocked) return '账号状态异常，已停止自动回复';
    if (!String(text ?? '').trim()) return '没有要发送的内容';
    const st = await getAutoReplyState();
    const c = st.contacts[phone];
    if (!manual) {
      if (!settings.autoReplyEnabled) return '自动回复已关闭';
      const rec = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
      if ((await coop.takeoverStatus(phone, rec)).active) return '人工跟进中，暂停自动回复';
      if (ruleId && c?.rules?.[ruleId]) return '这条话术已经回复过这位达人';
      const perDay = Math.max(1, Number(settings.autoReplyPerContactDaily) || 3);
      if (repliesToday(c) >= perDay) return `今天已经自动回复这位达人 ${perDay} 次，达到上限`;
      if (st.pending.some((p) => p.phone === phone)) return '已有待发的回复';
      if (st.sentLog.length + st.pending.length >= settings.autoReplyHourlyLimit) return `已达到每小时自动回复上限 ${settings.autoReplyHourlyLimit} 次`;
    }
    const delay = manual ? 0 : randomMs(settings.autoReplyDelayMinSec ?? 30, settings.autoReplyDelayMaxSec ?? 90);
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      phone,
      chatId,
      name,
      ruleId,
      ruleLabel: ruleLabel || (ruleId ? ruleId : 'AI 草稿'),
      keyword: '',
      text: String(text).trim(),
      images,
      stage,
      dueAt: Date.now() + delay,
      tries: 0,
      manual,
      via,
      draftId,
    };
    log.step(manual ? '确认发送 AI 建议' : 'AI 命中话术，排队回复', { phone, result: `${ruleId || 'AI 草稿'}，${Math.round(delay / 1000)} 秒后` });
    await patchState((s) => ({
      pending: [...s.pending, item],
      contacts: ruleId ? contactWith(s, phone, (x) => ({ ...x, rules: { ...x.rules, [ruleId]: 'pending' } })) : s.contacts,
      recent: withRecent(s.recent, {
        phone,
        name,
        result: '待回复',
        detail: manual ? `我确认发送「${item.ruleLabel}」` : `AI 识别命中「${item.ruleLabel}」，约 ${Math.round(delay / 1000)} 秒后回复`,
      }),
    }));
    await scheduleProcessing();
    return null;
  });
}

/** 内容脚本报告的「自己发出的消息」：我手动发的 → 人工接管，取消这个达人待发的自动回复。 */
export function onOutgoing(tabId, raw) {
  return serial(async () => {
    const phone = asPhone(raw?.phone) || (await lidLookup(raw?.chatId));
    const msg = { ...raw, phone };
    await patchState((s) => ({ listen: { ...s.listen, lastEventAt: Date.now(), warning: 0 } }));
    const res = await coop.onOutgoing(msg);
    if (res.takeover) {
      const s = await getAutoReplyState();
      for (const p of s.pending.filter((x) => x.phone === msg.phone)) {
        await patchState((st) => ({ pending: st.pending.filter((x) => x.id !== p.id) }));
        await releaseInner(p, '未回复', '我手动回复了，取消待发的自动回复');
      }
      await scheduleProcessing();
    }
    return {};
  });
}

// ---------- 发送到期的回复 ----------

async function findWhatsAppTab() {
  const [tab] = await chrome.tabs.query({ url: WA_URL_PATTERN });
  return tab || null;
}

async function sendToPage(item, driver) {
  const tab = await findWhatsAppTab();
  if (!tab) return { ok: false, error: '没有打开 WhatsApp 网页版', possiblySent: false };
  try {
    const sending = chrome.tabs.sendMessage(tab.id, { type: 'wa:reply', phone: item.phone, chatId: item.chatId, text: item.text, driver });
    const res = await withTimeout(sending, 180_000, 'TIMEOUT');
    return res || { ok: false, error: '页面没有响应', possiblySent: false };
  } catch (err) {
    // 超时：页面可能已经在发送，按「可能已发出」处理，不再重发。
    if (err.message === 'TIMEOUT') return { ok: false, error: '页面 3 分钟没有回报发送结果', possiblySent: true };
    return { ok: false, error: `页面没有响应（${err.message}）`, possiblySent: false };
  }
}

/** 发送一条：DOM 驱动在队列锁内进行，且队列没有正在处理的任务时才发（否则 busy）。 */
async function dispatch(item, settings) {
  if (settings.sendDriver === 'wajs') return sendToPage(item, 'wajs');
  return runExclusive(async () => {
    if ((await getRunState()).current) return { busy: true };
    return sendToPage(item, 'dom');
  });
}

/** 取出一条到期的回复（同时从 pending 中移除）。 */
function takeDue() {
  return serial(async () => {
    let taken = null;
    await patchState((s) => {
      const now = Date.now() + 500;
      const idx = s.pending.findIndex((p) => p.dueAt <= now);
      if (idx < 0) return {};
      taken = s.pending[idx];
      return { pending: s.pending.filter((_, i) => i !== idx) };
    });
    return taken;
  });
}

/** 放弃一条待发的回复（去掉占位）。调用方已持有自动回复锁时用这个。 */
function releaseInner(item, result, detail) {
  log.step(result === '回复失败' ? '自动回复失败' : '取消自动回复', { phone: item.phone, level: result === '回复失败' ? 'warn' : 'info', result: detail });
  return patchState((s) => ({
    contacts: contactWith(s, item.phone, (c) => {
      if (c.rules[item.ruleId] === 'pending') delete c.rules[item.ruleId];
      return c;
    }),
    recent: withRecent(s.recent, { phone: item.phone, name: item.name, result, detail }),
  }));
}

function release(item, result, detail) {
  return serial(() => releaseInner(item, result, detail));
}

/** 文字发出后按顺序发图片（只有 wa-js 驱动能发）。返回说明文字（例如「图片需要切换到 wa-js 驱动」），全部成功返回空。 */
async function sendImages(item, settings) {
  return (await sendImageList(item, settings)).note;
}

/**
 * 按顺序发图片（wa-js；AI 草稿和 v0.18.1 起的开场白 / 跟进共用）。item：{ phone, chatId, images: [图片 id] }。
 * 返回 { sent, total, note（全部成功为空）, error, possiblySent }。某一张失败或可能没发出就停下，后面的不发（避免顺序乱掉或重复）。
 */
export async function sendImageList(item, settings, { firstGap = true } = {}) {
  const ids = item.images || [];
  const total = ids.length;
  const done = (sent, note, extra = {}) => ({ sent, total, note, ...extra });
  if (!total) return done(0, '');
  if (settings.sendDriver !== 'wajs') return done(0, `有 ${total} 张图片没发：图片需要切换到 wa-js 驱动`, { error: '图片需要 wa-js 驱动' });
  const tab = await findWhatsAppTab();
  if (!tab) return done(0, '图片没发：WhatsApp 网页版没有打开', { error: 'WhatsApp 网页版没有打开' });
  let sent = 0;
  for (const [i, id] of ids.entries()) {
    if (i > 0 || firstGap) await sleep(randomMs(settings.autoReplyImageGapMinSec ?? 3, settings.autoReplyImageGapMaxSec ?? 8));
    const img = await getImage(id);
    if (!img) continue; // 图片被删了
    const image = { base64: await blobToBase64(img.blob), mimetype: img.type || img.blob.type || 'image/jpeg', filename: `${id}.${(img.type || 'image/jpeg').split('/')[1] || 'jpg'}` };
    await notePluginSend(item.phone, '', 'image');
    let res;
    try {
      res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:sendImage', phone: item.phone, chatId: item.chatId, image, caption: '', driver: 'wajs' }), 180_000, 'TIMEOUT');
    } catch (err) {
      res = { ok: false, error: err.message === 'TIMEOUT' ? '页面 3 分钟没有回报' : err.message, possiblySent: err.message === 'TIMEOUT' };
    }
    if (!res?.ok) {
      log.step('图片没发出', { phone: item.phone, level: 'warn', result: res?.error || '未知原因' });
      // 可能已经发出时不再继续发后面的，避免顺序乱掉或重复
      const note = `第 ${sent + 1} 张图片${res?.possiblySent ? '可能没发出' : '没发出'}：${res?.error || '未知原因'}${ids.length - sent > 1 ? '，后面的也没发' : ''}`;
      return done(sent, note, { error: res?.error || '未知原因', possiblySent: Boolean(res?.possiblySent) });
    }
    sent += 1;
  }
  return done(sent, '');
}

/** AI 草稿没发出去：草稿保留并标红（可以重试）。 */
function draftFailed(item, error) {
  if (!item.draftId) return Promise.resolve();
  return aiReply.draftSendResult(item, { ok: false, error }).catch((err) => log.error('处理草稿发送结果失败', err.message));
}

/** 闹钟到点：逐条发送到期的回复（可重复调用）。 */
export async function processDue() {
  for (;;) {
    const item = await takeDue();
    if (!item) break;
    const settings = await getSettings();
    const run = await getRunState();
    if (run.blocked) {
      await release(item, '未回复', '账号状态异常，已停止自动回复');
      await draftFailed(item, '账号状态异常，已停止发送');
      continue;
    }
    if (!settings.autoReplyEnabled && !item.manual) {
      await release(item, '未回复', '自动回复已关闭');
      continue;
    }
    const s = await getAutoReplyState();
    if (!item.manual && s.sentLog.length >= settings.autoReplyHourlyLimit) {
      await release(item, '未回复', `已达到每小时自动回复上限 ${settings.autoReplyHourlyLimit} 次`);
      continue;
    }
    const perDay = Math.max(1, Number(settings.autoReplyPerContactDaily) || 3);
    if (!item.manual && repliesToday(s.contacts[item.phone]) >= perDay) {
      await release(item, '未回复', `今天已经自动回复这位达人 ${perDay} 次，达到上限`);
      continue;
    }
    // 排队期间我手动回复了：不发（我在侧边栏确认发送的除外）
    const rec = (await ds.listAll()).find((r) => r.手机号 === item.phone) || null;
    if (!item.manual && (await coop.takeoverStatus(item.phone, rec)).active) {
      await release(item, '未回复', '人工跟进中，暂停自动回复');
      continue;
    }

    await notePluginSend(item.phone, item.text, 'text'); // 先记下，页面回报「自己发出的消息」时就知道是插件发的
    const res = await dispatch(item, settings);
    if (res.busy) {
      if (item.tries + 1 >= DOM_BUSY_MAX_TRIES) {
        await release(item, '未回复', '发送队列一直在处理任务，DOM 驱动无法插入回复');
        await draftFailed(item, '发送队列一直在处理任务，DOM 驱动无法插入回复');
      } else {
        await serial(() => patchState((st) => ({ pending: [...st.pending, { ...item, tries: item.tries + 1, dueAt: Date.now() + DOM_BUSY_RETRY_MS }] })));
      }
      continue;
    }
    if (res.ok) {
      log.step('已自动回复', { phone: item.phone, result: `${item.ruleId}「${item.ruleLabel}」` });
      await serial(() =>
        patchState((st) => ({
          sentLog: [...st.sentLog, Date.now()],
          contacts: contactWith(st, item.phone, (c) => ({ ...c, rules: item.ruleId ? { ...c.rules, [item.ruleId]: Date.now() } : c.rules, replyTimes: [...c.replyTimes.filter((t) => t >= startOfToday()), Date.now()] })),
        })),
      );
      const imageNote = await sendImages(item, settings);
      await logEvent({ type: EVENT.AUTO_REPLY, phone: item.phone, templateId: item.ruleId, stage: item.stage, driver: settings.sendDriver, ...(item.via ? { ai: item.via } : {}) });
      await addAction({ kind: 'reply', phone: item.phone, name: item.name || item.phone, label: `${VIA_LABEL[item.via] || '自动回复'} ${item.ruleId}「${item.ruleLabel}」${item.images?.length ? `（${imageNote ? '文字已发' : `文字 + ${item.images.length} 张图片`}）` : ''}${imageNote ? `；${imageNote}` : ''}` });
      await serial(() =>
        patchState((st) => ({
          recent: withRecent(st.recent, { phone: item.phone, name: item.name, result: '已自动回复', detail: `「${item.ruleLabel}」${imageNote ? `；${imageNote}` : ''}` }),
        })),
      );
      if (item.draftId) await aiReply.draftSendResult(item, { ok: true, imageNote }).catch((err) => log.error('处理草稿发送结果失败', err.message));
    } else if (res.possiblySent) {
      log.step('自动回复未确认', { phone: item.phone, level: 'warn', result: `${res.error}（可能已发出，不再重发）` });
      // 可能已经发出：保留占位，不再重发。
      await serial(() =>
        patchState((st) => ({
          sentLog: [...st.sentLog, Date.now()],
          contacts: contactWith(st, item.phone, (c) => ({ ...c, rules: item.ruleId ? { ...c.rules, [item.ruleId]: Date.now() } : c.rules, replyTimes: [...c.replyTimes, Date.now()] })),
          recent: withRecent(st.recent, { phone: item.phone, name: item.name, result: '回复未确认', detail: `${res.error}（可能已发出，不再重发）` }),
        })),
      );
      if (item.draftId) await aiReply.draftSendResult(item, { possiblySent: true, error: res.error }).catch((err) => log.error('处理草稿发送结果失败', err.message));
    } else {
      await release(item, '回复失败', res.error || '未知原因');
      await draftFailed(item, res.error || '未知原因');
    }
  }
  await scheduleProcessing();
}

// ---------- 清空 ----------

/** 清空待发的回复（关闭开关、检测到封禁时）。 */
export function clearPending(detail) {
  return serial(async () => {
    await patchState((s) => {
      let contacts = s.contacts;
      for (const p of s.pending) {
        contacts = contactWith({ contacts }, p.phone, (c) => {
          if (c.rules[p.ruleId] === 'pending') delete c.rules[p.ruleId];
          return c;
        });
      }
      const recent = s.pending.reduce((list, p) => withRecent(list, { phone: p.phone, name: p.name, result: '未回复', detail }), s.recent);
      return { pending: [], contacts, recent };
    });
    await chrome.alarms.clear(ALARM_AUTOREPLY);
  });
}
