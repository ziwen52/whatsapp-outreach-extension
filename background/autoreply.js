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
// v0.11.0 起：
//   - 合并对方最近 2 分钟内的消息，只在适用于这位达人（品牌、合作阶段）的自动回复话术里匹配关键词，命中多条取关键词最长的；
//   - 匹配之前先按消息自动推进合作阶段（background/coop.js），推进后的阶段参与匹配；
//   - 我手动发过消息 → 人工接管，暂停对这个达人的自动回复（background/coop.js）；
//   - 每个达人每天最多 autoReplyPerContactDaily 次，全局每小时最多 autoReplyHourlyLimit 次；
//   - 回复前随机等待 autoReplyDelayMinSec~MaxSec 秒，先发文字，再按顺序发图片（每张间隔 3~8 秒，只有 wa-js 驱动能发图片）；
//   - 没命中任何话术时不回复，弹桌面通知；每次自动回复写进发送日志（话术 ID + 阶段）和「最近动作」。
import * as ds from '../datasource/index.js';
import { STATUS, REPLY_UPDATABLE, coopOptions } from '../datasource/index.js';
import { matchRefusal, lastMessageText, parseDateTime } from '../shared/followup.js';
import { logEvent, firstContactAt, EVENT } from '../shared/events.js';
import { addToBlacklist, blacklistSet } from '../shared/blacklist.js';
import { KEYS, get, update, withLock, getSettings, saveSettings } from '../shared/storage.js';
import { decideReply, matchRule } from '../shared/replies.js';
import { getLibrary, autoReplyRules } from '../shared/scripts.js';
import { getImage } from '../shared/images.js';
import { notePluginSend, addAction, noteOutgoing } from '../shared/coop-state.js';
import { withTimeout } from '../content/drivers/common.js';
import { getRunState, runExclusive } from './queue.js';
import * as coop from './coop.js';
import * as scheduler from './scheduler.js';
import { aiConfig } from '../shared/ai.js';
import { aiFallback } from './ai-intent.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('自动回复');

export const ALARM_AUTOREPLY = 'wa-outreach:autoreply';
const LOCK = 'wa-outreach:autoreply';
const MERGE_MS = 2 * 60_000;
const AI_HISTORY = 5; // 发给 AI 的最近消息条数
// 「最近动作」里的说明：AI 自动选的话术 / 我确认的 AI 建议 / 我确认的 AI 草稿
const VIA_LABEL = { ai: 'AI 自动回复', confirmed: '确认 AI 建议', draft: '发送 AI 草稿' }; // 合并对方最近 2 分钟内的消息
const NO_MATCH_NOTIFY_MS = 10 * 60_000; // 同一达人「没匹配到话术」的通知 10 分钟内只弹一次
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
  return { ...s.contacts, [phone]: change({ ...c, rules: { ...c.rules }, recentTexts: [...(c.recentTexts || [])], replyTimes: [...(c.replyTimes || [])] }) };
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
  const refusedStage = coopOptions(settings).refused;
  for (const r of records) {
    const fields = { 最后回复时间: time, 最后客户消息: lastMessageText({ text }) };
    if (refusal && r.状态 !== STATUS.SENDING) {
      fields.状态 = STATUS.REFUSED;
      fields.下次跟进时间 = '';
      fields.失败原因 = `对方回复了拒绝词「${refusal}」，已加入黑名单`;
      if (refusedStage) fields.合作阶段 = refusedStage; // 合作阶段改为「不感兴趣」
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
export async function onIncoming(tabId, msg) {
  const res = await serial(() => handleIncoming(msg));
  // 关键词没命中、开了 AI：在锁外调用 AI（可能要十几秒），不挡住其他消息
  if (res?.ai) await aiFallback(res.ai).catch((err) => log.error('AI 识别意图失败', err));
  return {};
}

async function handleIncoming(msg) {
  {
    const { id = '', phone = '', chatId = '', text = '', at = Date.now() } = msg;
    const state = await getAutoReplyState();
    if (id && state.seenIds.includes(id)) return {};
    await patchState((s) => ({ seenIds: id ? [id, ...s.seenIds].slice(0, SEEN_LIMIT) : s.seenIds }));

    log.step('收到新消息', { phone: phone || chatId, result: `驱动 ${msg.driver || '?'}` });
    if (!phone) {
      await patchState((s) => ({ recent: withRecent(s.recent, { phone: chatId || '未知', result: '未处理', detail: '无法识别对方号码' }) }));
      return {};
    }

    const settings = await getSettings();
    const records = await markReplied(phone, at, text);
    let record = records[0] || null;
    const name = record?.客户名 || '';
    const now = Date.now();
    const firstReplyBefore = state.contacts[phone]?.firstReplyAt || 0; // 这条消息之前有没有回复过（兜底话术只用在第一次回复）
    // 记录客户的第一次回复时间、最后一条消息时间（不论是否开启自动回复），以及最近 2 分钟内的消息（合并匹配用）。
    await patchState((s) => ({
      contacts: contactWith(s, phone, (c) => ({
        ...c,
        firstReplyAt: c.firstReplyAt || at,
        lastIncomingAt: at,
        recentTexts: [...c.recentTexts.filter((x) => now - x.at < MERGE_MS), { text, at: now }].slice(-20),
        history: [...(c.history || []), String(text).slice(0, 500)].slice(-AI_HISTORY), // 最近几条消息（AI 识别意图用）
      })),
    }));

    // 回复了拒绝词或在黑名单里的号码：永不再联系，也不自动回复（拒绝词已在 markReplied 里把阶段改为「不感兴趣」）
    if (matchRefusal(text, settings.refusalKeywords) || (await blacklistSet()).has(phone)) return {};

    // 按消息自动推进合作阶段（不受自动回复开关影响）；推进后的阶段参与下面的匹配
    record = await coop.autoAdvance(record, text, settings);

    if (!settings.autoReplyEnabled) return {};
    const skip = (detail) => {
      log.step('不自动回复', { phone, result: detail });
      return patchState((s) => ({ recent: withRecent(s.recent, { phone, name, result: '未回复', detail }) }));
    };

    if ((await getRunState()).blocked) {
      await skip('账号状态异常，已停止自动回复');
      return {};
    }
    if (settings.autoReplyOnlyKnown && !record) {
      await skip('数据表里没有这个号码');
      return {};
    }
    const takeover = await coop.takeoverStatus(phone, record);
    if (takeover.active) {
      await skip('人工跟进中，暂停自动回复');
      return {};
    }
    const state1 = await getAutoReplyState();
    const contact = state1.contacts[phone] || null;
    const perDay = Math.max(1, Number(settings.autoReplyPerContactDaily) || 3);
    if (repliesToday(contact) >= perDay) {
      await skip(`今天已经自动回复这位达人 ${perDay} 次，达到上限`);
      return {};
    }

    // 合并最近 2 分钟内的消息一起匹配
    // 用空格连起来（不用换行）：分两条发的「received it」+「today」也能命中「received it today」
    const combined = (contact?.recentTexts || []).map((x) => x.text).join(' ');
    const lib = await getLibrary(settings);
    // 话术库里用途是「自动回复」、启用、适用于这位达人（品牌、合作阶段）的话术，变量按他的记录替换
    const rules = autoReplyRules(lib, record || { 手机号: phone }, settings);
    const decision = decideReply({
      text: combined,
      rules,
      fallback: { enabled: settings.fallbackReplyEnabled, text: settings.fallbackReplyText },
      contact: contact ? { ...contact, firstReplyAt: firstReplyBefore } : null,
    });
    if (decision.skip) {
      await skip(decision.skip);
      // 关键词没命中：开了 AI 时交给 AI 识别意图（在锁外进行，AI 失败再按没匹配通知）
      const cfg = aiConfig(settings);
      if (decision.noMatch && cfg.enabled && (cfg.intentEnabled || cfg.draftEnabled)) {
        const latest = await getAutoReplyState();
        const used = latest.contacts[phone]?.rules || {};
        const candidates = rules
          .filter((r) => !used[r.id])
          .map((r) => {
            const s = lib.items.find((x) => x.id === r.id);
            return { id: r.id, name: s?.name || r.id, intent: s?.intent || '', keywords: r.keywords || '', reply: r.reply, images: s?.images || [] };
          });
        if (candidates.length || cfg.draftEnabled) {
          return {
            ai: {
              phone,
              chatId,
              name,
              stage: String(record?.合作阶段 ?? '').trim(),
              messages: latest.contacts[phone]?.history || [text],
              combined,
              candidates,
              // 草稿参考的语气：话术原文（变量不替换，不把达人的名字等发给 AI）
              samples: rules.map((r) => lib.items.find((x) => x.id === r.id)?.text).filter(Boolean).slice(0, 6),
            },
          };
        }
      }
      // 这条新消息本身什么都没命中（不管合并后是不是命中了已经回复过的话术）：需要我处理
      if (settings.autoReplyNotifyNoMatch && (decision.noMatch || !matchRule(text, rules))) {
        await coop.notify(`nomatch:${phone}`, `${name || phone} 发来消息，需要你处理`, `没有匹配的自动回复话术：${String(text).slice(0, 80)}`, { throttleMs: NO_MATCH_NOTIFY_MS });
      }
      return {};
    }

    const script = lib.items.find((s) => s.id === decision.rule.id);
    const keyword = decision.rule.matchedKeyword || '';
    const existing = state1.pending.find((p) => p.phone === phone);
    if (existing && (existing.keyword || '').length >= keyword.length) {
      await skip(`已有待发的回复（「${existing.ruleLabel}」）`);
      return {};
    }
    if (!existing && state1.sentLog.length + state1.pending.length >= settings.autoReplyHourlyLimit) {
      await skip(`已达到每小时自动回复上限 ${settings.autoReplyHourlyLimit} 次`);
      return {};
    }

    const delay = randomMs(settings.autoReplyDelayMinSec ?? 30, settings.autoReplyDelayMaxSec ?? 90);
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      phone,
      chatId,
      name,
      ruleId: decision.rule.id,
      ruleLabel: script?.name || decision.rule.keywords,
      keyword,
      text: decision.text,
      images: script?.images || [],
      stage: String(record?.合作阶段 ?? ''),
      dueAt: Date.now() + delay,
      tries: 0,
    };
    log.step('自动回复排队', { phone, result: `${item.ruleId}「${item.ruleLabel}」，${Math.round(delay / 1000)} 秒后` });
    // 先占位（rules[话术] = 'pending'），保证同一话术不会因为连续几条消息而重复回复。
    // 已经有待发的回复、但这次命中的关键词更具体：换成这一条。
    await patchState((s) => ({
      pending: [...s.pending.filter((p) => p.phone !== phone), existing ? { ...item, dueAt: existing.dueAt } : item],
      contacts: contactWith(s, phone, (c) => {
        if (existing && c.rules[existing.ruleId] === 'pending') delete c.rules[existing.ruleId];
        return { ...c, rules: { ...c.rules, [item.ruleId]: 'pending' } };
      }),
      recent: withRecent(s.recent, { phone, name, result: '待回复', detail: `${existing ? '换成更具体的' : '命中'}「${item.ruleLabel}」（关键词「${keyword || '兜底'}」），约 ${Math.round(((existing?.dueAt ?? item.dueAt) - Date.now()) / 1000)} 秒后回复` }),
    }));
    await scheduleProcessing();
    return {};
  }
}

/**
 * 把一条回复放进待发队列（AI 识别到的话术，或我在侧边栏确认的 AI 建议 / 草稿）。
 * 返回 null 表示已排队，否则返回没能排队的原因。
 * manual：我在侧边栏确认发送的——不受人工接管、自动回复开关和次数上限限制，马上发送（封禁状态仍然不发）。
 */
export function queueReply({ phone, chatId = '', name = '', ruleId = '', ruleLabel = '', text, images = [], stage = '', manual = false, via = '' }) {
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
export function onOutgoing(tabId, msg) {
  return serial(async () => {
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
  const ids = item.images || [];
  if (!ids.length) return '';
  if (settings.sendDriver !== 'wajs') return `有 ${ids.length} 张图片没发：图片需要切换到 wa-js 驱动`;
  const tab = await findWhatsAppTab();
  if (!tab) return '图片没发：WhatsApp 网页版没有打开';
  let sent = 0;
  for (const id of ids) {
    await sleep(randomMs(settings.autoReplyImageGapMinSec ?? 3, settings.autoReplyImageGapMaxSec ?? 8));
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
      log.step('自动回复的图片没发出', { phone: item.phone, level: 'warn', result: res?.error || '未知原因' });
      // 可能已经发出时不再继续发后面的，避免顺序乱掉或重复
      return `第 ${sent + 1} 张图片${res?.possiblySent ? '可能没发出' : '没发出'}：${res?.error || '未知原因'}${ids.length - sent > 1 ? '，后面的也没发' : ''}`;
    }
    sent += 1;
  }
  return '';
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
      await noteOutgoing(item.phone);
      const imageNote = await sendImages(item, settings);
      await logEvent({ type: EVENT.AUTO_REPLY, phone: item.phone, templateId: item.ruleId, stage: item.stage, driver: settings.sendDriver, ...(item.via ? { ai: item.via } : {}) });
      await addAction({ kind: 'reply', phone: item.phone, name: item.name || item.phone, label: `${VIA_LABEL[item.via] || '自动回复'} ${item.ruleId}「${item.ruleLabel}」${item.images?.length ? `（${imageNote ? '文字已发' : `文字 + ${item.images.length} 张图片`}）` : ''}${imageNote ? `；${imageNote}` : ''}` });
      await serial(() =>
        patchState((st) => ({
          recent: withRecent(st.recent, { phone: item.phone, name: item.name, result: '已自动回复', detail: `「${item.ruleLabel}」${imageNote ? `；${imageNote}` : ''}` }),
        })),
      );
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
