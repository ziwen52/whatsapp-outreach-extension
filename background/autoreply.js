// 回复识别与自动回复。
//
// 回复识别（不论自动回复开没开）：收到对方新消息 → 数据表里这个号码的记录改为「主动联系·等待Amazon主页」并写入「最后回复时间」
//   （只改 未建联 / 已建联·等待回复 / 发送失败 / 跳过；「发送中」和自定义状态不改，只写时间）。
// 自动回复（侧边栏总开关，默认关闭）：
//   - 默认只回复数据表里有记录的号码（设置可关）；
//   - 话术库按关键词匹配，同一客户的同一条规则只回复一次；客户首次回复且没命中规则时可用兜底话术；
//   - 回复前随机等待 20~60 秒（chrome.alarms）；每小时自动回复条数有上限；
//   - 账号处于封禁状态（run_state.blocked）时一律不回复，并清空待发的回复；
//   - DOM 驱动只能回复当前打开的对话，且要等发送队列没有正在处理的任务（用队列锁避免页面被跳转打断）。
//
// 状态存在 chrome.storage.local 的 autoreply_state 键：
//   { contacts: { 号码: { firstReplyAt, lastIncomingAt, rules: { 规则id: 回复时间 | 'pending' } } },
//     pending: [待发送的回复], sentLog: [最近一小时的发送时间], recent: [最近 10 条记录], seenIds: [], domUnread }
import * as ds from '../datasource/index.js';
import { STATUS, REPLY_UPDATABLE } from '../datasource/index.js';
import { matchRefusal, lastMessageText, parseDateTime } from '../shared/followup.js';
import { logEvent, firstContactAt, EVENT } from '../shared/events.js';
import { addToBlacklist, blacklistSet } from '../shared/blacklist.js';
import { KEYS, get, update, withLock, getSettings, saveSettings } from '../shared/storage.js';
import { decideReply } from '../shared/replies.js';
import { getLibrary, autoReplyRules } from '../shared/scripts.js';
import { withTimeout } from '../content/drivers/common.js';
import { getRunState, runExclusive } from './queue.js';
import * as scheduler from './scheduler.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('自动回复');

export const ALARM_AUTOREPLY = 'wa-outreach:autoreply';
const LOCK = 'wa-outreach:autoreply';
const DELAY_MIN_SEC = 20;
const DELAY_MAX_SEC = 60;
const HOUR_MS = 3600_000;
const RECENT_LIMIT = 10;
const SEEN_LIMIT = 300;
const DOM_BUSY_RETRY_MS = 60_000;
const DOM_BUSY_MAX_TRIES = 10;
const WA_URL_PATTERN = 'https://web.whatsapp.com/*';

const DEFAULT_STATE = Object.freeze({ contacts: {}, pending: [], sentLog: [], recent: [], seenIds: [], domUnread: 0 });

const serial = (fn) => withLock(LOCK, fn);

function pad(n) {
  return String(n).padStart(2, '0');
}
function formatDateTime(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function normalize(raw) {
  const s = { ...DEFAULT_STATE, ...(raw || {}) };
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

function withRecent(list, entry) {
  return [{ at: formatDateTime(), ...entry }, ...list].slice(0, RECENT_LIMIT);
}

function contactWith(s, phone, change) {
  const c = s.contacts[phone] || { firstReplyAt: 0, lastIncomingAt: 0, rules: {} };
  return { ...s.contacts, [phone]: change({ ...c, rules: { ...c.rules } }) };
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

/** 回复识别：更新数据表里这个号码的记录。返回匹配到的记录。 */
async function markReplied(phone, at, text) {
  const records = (await ds.listAll()).filter((r) => r.手机号 === phone);
  const time = formatDateTime(new Date(at));
  const settings = await getSettings();
  const refusal = matchRefusal(text, settings.refusalKeywords);
  if (refusal && records.length) {
    await addToBlacklist(phone, `回复了拒绝词「${refusal}」`);
    log.step('对方回复了拒绝词，标为已拒绝并加入黑名单', { phone, result: refusal });
  }
  for (const r of records) {
    const fields = { 最后回复时间: time, 最后客户消息: lastMessageText({ text }) };
    if (refusal && r.状态 !== STATUS.SENDING) {
      fields.状态 = STATUS.REFUSED;
      fields.下次跟进时间 = '';
      fields.失败原因 = `对方回复了拒绝词「${refusal}」，已加入黑名单`;
    } else if (REPLY_UPDATABLE.includes(r.状态)) {
      fields.状态 = STATUS.REPLIED;
      fields.下次跟进时间 = '';
    }
    try {
      await ds.updateRecord(r.id, fields);
    } catch (err) {
      log.warn('写入回复状态失败', err.message);
    }
  }
  const when = Number.isFinite(at) ? at : Date.now();
  await logEvent({ type: EVENT.REPLY, phone, at: when, contacted: await wasContacted(phone, when, records) }, { oncePerDay: true });
  return records;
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

/** 内容脚本报告的新消息（只有对方发来的）。 */
export function onIncoming(tabId, msg) {
  return serial(async () => {
    const { id = '', phone = '', chatId = '', text = '', at = Date.now() } = msg;
    const state = await getAutoReplyState();
    if (id && state.seenIds.includes(id)) return {};
    await patchState((s) => ({ seenIds: id ? [id, ...s.seenIds].slice(0, SEEN_LIMIT) : s.seenIds }));

    log.step('收到新消息', { phone: phone || chatId, result: `驱动 ${msg.driver || '?'}` });
    if (!phone) {
      await patchState((s) => ({ recent: withRecent(s.recent, { phone: chatId || '未知', result: '未处理', detail: '无法识别对方号码' }) }));
      return {};
    }

    const records = await markReplied(phone, at, text);
    const name = records[0]?.客户名 || '';
    const contact = state.contacts[phone] || null;
    // 记录客户的第一次回复时间（不论是否开启自动回复），用于判断「首次回复」。
    await patchState((s) => ({ contacts: contactWith(s, phone, (c) => ({ ...c, firstReplyAt: c.firstReplyAt || at, lastIncomingAt: at })) }));

    const settings = await getSettings();
    if (!settings.autoReplyEnabled) return {};
    // 回复了拒绝词或在黑名单里的号码：永不再联系，也不自动回复
    if (matchRefusal(text, settings.refusalKeywords) || (await blacklistSet()).has(phone)) return {};
    const skip = (detail) => {
      log.step('不自动回复', { phone, result: detail });
      return patchState((s) => ({ recent: withRecent(s.recent, { phone, name, result: '未回复', detail }) }));
    };

    if ((await getRunState()).blocked) {
      await skip('账号状态异常，已停止自动回复');
      return {};
    }
    if (settings.autoReplyOnlyKnown && !records.length) {
      await skip('数据表里没有这个号码');
      return {};
    }

    const decision = decideReply({
      text,
      // 话术库里用途是「自动回复」、启用、适用于这位达人（品牌、合作阶段）的话术，变量按他的记录替换
      rules: autoReplyRules(await getLibrary(settings), records[0] || { 手机号: phone }, settings),
      fallback: { enabled: settings.fallbackReplyEnabled, text: settings.fallbackReplyText },
      contact,
    });
    if (decision.skip) {
      await skip(decision.skip);
      return {};
    }

    const fresh = await getAutoReplyState();
    if (fresh.sentLog.length + fresh.pending.length >= settings.autoReplyHourlyLimit) {
      {
      await skip(`已达到每小时自动回复上限 ${settings.autoReplyHourlyLimit} 条`);
      return {};
    }
    }

    const delay = Math.round((DELAY_MIN_SEC + (DELAY_MAX_SEC - DELAY_MIN_SEC) * Math.random()) * 1000);
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      phone,
      chatId,
      name,
      ruleId: decision.rule.id,
      ruleLabel: decision.rule.keywords,
      text: decision.text,
      dueAt: Date.now() + delay,
      tries: 0,
    };
    log.step('自动回复排队', { phone, result: `规则「${item.ruleLabel}」，${Math.round(delay / 1000)} 秒后` });
    // 先占位（rules[规则] = 'pending'），保证同一规则不会因为连续几条消息而重复回复。
    await patchState((s) => ({
      pending: [...s.pending, item],
      contacts: contactWith(s, phone, (c) => ({ ...c, rules: { ...c.rules, [item.ruleId]: 'pending' } })),
      recent: withRecent(s.recent, { phone, name, result: '待回复', detail: `命中「${item.ruleLabel}」，约 ${Math.round(delay / 1000)} 秒后回复` }),
    }));
    await scheduleProcessing();
    return {};
  });
}

/** DOM 驱动：聊天列表的未读对话数量（侧边栏据此提示切到 wa-js）。 */
export function onDomUnread(tabId, { count }) {
  return serial(async () => {
    await patchState(() => ({ domUnread: Number(count) || 0 }));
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

function release(item, result, detail) {
  log.step(result === '回复失败' ? '自动回复失败' : '取消自动回复', { phone: item.phone, level: result === '回复失败' ? 'warn' : 'info', result: detail });
  return serial(() =>
    patchState((s) => ({
      contacts: contactWith(s, item.phone, (c) => {
        if (c.rules[item.ruleId] === 'pending') delete c.rules[item.ruleId];
        return c;
      }),
      recent: withRecent(s.recent, { phone: item.phone, name: item.name, result, detail }),
    })),
  );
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
      continue;
    }
    if (!settings.autoReplyEnabled) {
      await release(item, '未回复', '自动回复已关闭');
      continue;
    }
    const s = await getAutoReplyState();
    if (s.sentLog.length >= settings.autoReplyHourlyLimit) {
      await release(item, '未回复', `已达到每小时自动回复上限 ${settings.autoReplyHourlyLimit} 条`);
      continue;
    }

    const res = await dispatch(item, settings);
    if (res.busy) {
      if (item.tries + 1 >= DOM_BUSY_MAX_TRIES) {
        await release(item, '未回复', '发送队列一直在处理任务，DOM 驱动无法插入回复');
      } else {
        await serial(() => patchState((st) => ({ pending: [...st.pending, { ...item, tries: item.tries + 1, dueAt: Date.now() + DOM_BUSY_RETRY_MS }] })));
      }
      continue;
    }
    if (res.ok) {
      log.step('已自动回复', { phone: item.phone, result: `规则「${item.ruleLabel}」` });
      await serial(() =>
        patchState((st) => ({
          sentLog: [...st.sentLog, Date.now()],
          contacts: contactWith(st, item.phone, (c) => ({ ...c, rules: { ...c.rules, [item.ruleId]: Date.now() } })),
          recent: withRecent(st.recent, { phone: item.phone, name: item.name, result: '已自动回复', detail: `「${item.ruleLabel}」` }),
        })),
      );
    } else if (res.possiblySent) {
      log.step('自动回复未确认', { phone: item.phone, level: 'warn', result: `${res.error}（可能已发出，不再重发）` });
      // 可能已经发出：保留占位，不再重发。
      await serial(() =>
        patchState((st) => ({
          sentLog: [...st.sentLog, Date.now()],
          contacts: contactWith(st, item.phone, (c) => ({ ...c, rules: { ...c.rules, [item.ruleId]: Date.now() } })),
          recent: withRecent(st.recent, { phone: item.phone, name: item.name, result: '回复未确认', detail: `${res.error}（可能已发出，不再重发）` }),
        })),
      );
    } else {
      await release(item, '回复失败', res.error || '未知原因');
    }
  }
  await scheduleProcessing();
}

// ---------- 侧边栏操作 ----------

/** 自动回复总开关。关闭时清空待发的回复。 */
export async function setEnabled(enabled) {
  log.step(enabled ? '开启自动回复' : '关闭自动回复');
  await saveSettings({ autoReplyEnabled: Boolean(enabled) });
  if (!enabled) await clearPending('自动回复已关闭');
  return getAutoReplyState();
}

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
