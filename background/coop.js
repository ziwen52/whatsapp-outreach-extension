// 达人合作（后台）：「待我审核」的操作、下单后问收货的提醒、跳到聊天、人工接管、桌面通知、撤销最近动作。
// 状态在 shared/coop-state.js（coop_state 键）；数据表只通过 datasource/index.js 读写，合作阶段一律用 ds.changeStage。
// 收到消息时的识别规则在 background/autoreply.js（规则本身是 shared/flow.js 的纯函数）。
//
// 人工接管：插件之外、我自己在对话里发出的消息（插件发的会先记在 pluginSends 里，回报时对得上就不算）
//   → 人工跟进 takeoverHours 小时（或永久）：这段时间他再发消息不通知我（以后的自动回复也不回），数据表「人工跟进」列写「人工跟进中（至 …）」；
//   清空这一列、或在侧边栏 / 数据表点「结束」即结束。
// 合作阶段「人工讲解」本身就是永久人工（schema.js 里 talker: 'human'，v0.16 的 AI 不回复），离开这个阶段自动解除，不写「人工跟进」列。
import { revisitTick, OUTCOME } from '../shared/ai-drafts.js';
import * as ds from '../datasource/index.js';
import { COOP, BY, mapOldStage } from '../datasource/index.js';
import { getSettings, set, KEYS } from '../shared/storage.js';
import { asPhone } from '../shared/phone.js';
import * as aiReply from './ai-reply.js';
import { getCoopState, patchCoopState, addAction, consumePluginEcho, takeoverText, setReceipt } from '../shared/coop-state.js';
import { receiptTick } from '../shared/flow.js';
import { logEvent, EVENT } from '../shared/events.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('合作');

// ---------- 桌面通知 ----------

const NOTIFY_PREFIX = 'wa-outreach:';

/**
 * 弹一条桌面通知。key 相同的通知在 throttleMs 内只弹一次。没有通知权限（或在测试环境）时只记日志。
 * group（一般是号码）：同一组的通知共用一个通知 id，后来的替换前面的；mergeMs 内（2 分钟连着发的几条）只弹一次，
 * important 的（进了审核关卡）不受 mergeMs 限制，直接替换前面那条。
 */
export async function notify(key, title, message, { throttleMs = 0, group = '', mergeMs = 0, important = false } = {}) {
  const now = Date.now();
  const groupKey = group ? `group:${group}` : '';
  const allowed = await patchCoopState((s) => {
    if (throttleMs && now - (s.notified[key] || 0) < throttleMs) return { result: false };
    if (groupKey && mergeMs && !important && now - (s.notified[groupKey] || 0) < mergeMs) return { result: false };
    const stamp = groupKey ? { [key]: now, [groupKey]: now } : { [key]: now };
    const notified = Object.fromEntries(Object.entries({ ...s.notified, ...stamp }).filter(([, t]) => now - t < 7 * 86_400_000));
    return { notified, result: true };
  });
  if (!allowed) return false;
  log.step('桌面通知', { result: title });
  if (!globalThis.chrome?.notifications?.create) return true;
  try {
    await chrome.notifications.create(groupKey ? `${NOTIFY_PREFIX}${groupKey}` : `${NOTIFY_PREFIX}${key}:${now}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message: String(message).slice(0, 250),
      priority: 1,
    });
  } catch (err) {
    log.warn('弹出桌面通知失败', err.message);
  }
  return true;
}

/**
 * 点通知：切到 WhatsApp 网页版；按号码分组的通知（达人发来消息、AI 草稿、需要你处理）同时打开这个对话，并试着打开侧边栏
 * （chrome.sidePanel.open 要求用户操作触发，点通知算不算取决于 Chrome 版本，打不开就只记日志）。
 */
export async function onNotificationClicked(id) {
  if (!String(id).startsWith(NOTIFY_PREFIX)) return;
  chrome.notifications.clear(id).catch(() => {});
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (!tab) return;
  // 侧边栏要先开（第一个 await 之后用户操作可能就失效了）
  if (chrome.sidePanel?.open) {
    chrome.sidePanel.open({ windowId: tab.windowId }).then(
      () => log.step('点通知打开了侧边栏'),
      (err) => log.step('点通知没能打开侧边栏', { result: err?.message || String(err) }),
    );
  }
  // 侧边栏（已经开着的或刚打开的）切到「对话」页
  set(KEYS.UI_FOCUS, { tab: 'tabChat', at: Date.now() }).catch((err) => log.warn('通知侧边栏切到对话失败', err.message));
  const phone = String(id).match(/^wa-outreach:group:(\d{6,15})$/)?.[1] || '';
  if (phone) {
    try {
      await openChat(phone);
      return;
    } catch (err) {
      log.warn('点通知打开对话失败', err.message);
    }
  }
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

const who = (r) => r?.客户名 || r?.手机号 || '';

async function recordByPhone(phone) {
  return (await ds.listAll()).find((r) => r.手机号 === phone) || null;
}

/** 撤销一条最近动作：把那几列改回原来的值（合作阶段经过 changeStage，算我改的）。 */
export async function undoAction(id) {
  const state = await getCoopState();
  const action = state.actions.find((a) => a.id === id);
  if (!action) throw new Error('找不到这条动作（可能已经太旧了）');
  if (action.undone) throw new Error('这条已经撤销过了');
  if (!action.prev && !action.revisitAt) throw new Error('这条动作不能撤销');
  const record = await recordByPhone(action.phone);
  if (!record) throw new Error('数据表里找不到这位达人了');
  const { 合作阶段: stage, ...rest } = action.prev || {};
  const after = action.next?.合作阶段;
  if (stage !== undefined && after !== undefined && mapOldStage(record.合作阶段) !== after) {
    throw new Error(`合作阶段后来又改成了「${mapOldStage(record.合作阶段) || '空'}」，不能撤销这一步`);
  }
  if (stage !== undefined) await ds.changeStage(record, stage, { by: BY.ME, reason: `撤销：${action.label}`, fields: rest });
  else if (Object.keys(rest).length) await ds.updateRecord(record.id, rest);
  // 应用 AI 建议时设的回访：还是那一次设的就一起撤掉
  if (action.revisitAt) await patchCoopState((s) => (s.revisit?.[action.phone]?.at === action.revisitAt ? { revisit: Object.fromEntries(Object.entries(s.revisit).filter(([p]) => p !== action.phone)) } : {}));
  await patchCoopState((s) => ({ actions: s.actions.map((a) => (a.id === id ? { ...a, undone: true } : a)) }));
  log.step('撤销动作', { phone: action.phone, result: action.label });
  return {};
}

// ---------- 待我审核 ----------

/**
 * 每个关卡（和「人工讲解」）能做的操作：to 改成的阶段，need 必须填的（policy 合作政策 / reason 原因），field 原因写进哪一列。
 * 骗子在侧边栏要二次确认。
 */
export const REVIEW_ACTIONS = Object.freeze({
  [COOP.profileReview]: {
    pass: { to: COOP.videoPending, label: '资料审核通过', need: 'policy' },
    reject: { to: COOP.unqualified, label: '资料审核不通过', need: 'reason' },
    back: { to: COOP.collect, label: '资料有误，退回', need: 'reason' },
  },
  [COOP.videoReview]: {
    pass: { to: COOP.signup, label: '视频审核通过' },
    redo: { to: COOP.videoPending, label: '请对方重录', need: 'reason' },
    scam: { to: COOP.scam, label: '标记骗子' },
  },
  // 待填报名：报名完全由我人工确认（AI 不能推进）。确认了直接进人工讲解；要稍后去后台核对的先放进「报名待确认」
  [COOP.signup]: {
    confirm: { to: COOP.manual, label: '已确认报名' },
    filled: { to: COOP.signupReview, label: '标记已填写，稍后核对' },
  },
  [COOP.signupReview]: {
    confirm: { to: COOP.manual, label: '已确认收到报名' },
    back: { to: COOP.signup, label: '报名没收到，退回' },
  },
  [COOP.manual]: {
    ordered: { to: COOP.ordered, label: '已下单' },
  },
});

/** 「待我审核」里点的操作：gate 是我看到的阶段（防止期间被改过），action 见 REVIEW_ACTIONS。 */
export async function reviewAction({ phone, gate, action, reason = '', policy = '' }) {
  const spec = REVIEW_ACTIONS[gate]?.[action];
  if (!spec) throw new Error('不认识的审核操作');
  const record = await recordByPhone(phone);
  if (!record) throw new Error('数据表里找不到这位达人');
  const stage = mapOldStage(record.合作阶段);
  if (stage !== gate) throw new Error(`这位达人的合作阶段已经变成「${stage || '空'}」了，请刷新`);
  reason = String(reason ?? '').trim();
  policy = String(policy ?? '').trim();
  if (spec.need === 'policy' && !policy) throw new Error('请先填写合作政策');
  if (spec.need === 'reason' && !reason) throw new Error('请填写原因');
  const fields = {};
  if (spec.need === 'policy') fields.合作政策 = policy;
  if (spec.need === 'reason') fields.审核备注 = reason;
  const prev = { 合作阶段: stage, ...Object.fromEntries(Object.keys(fields).map((k) => [k, record[k] ?? ''])) };
  const updated = await ds.changeStage(record, spec.to, { by: BY.ME, reason: reason || spec.label, fields });
  if (gate !== COOP.manual) await logEvent({ type: EVENT.REVIEW, phone, gate, result: spec.label, ...(reason ? { reason: reason.slice(0, 100) } : {}) });
  const label = `${spec.label}：${stage} → ${spec.to}`;
  await addAction({ kind: 'review', phone, name: who(record), label, prev, next: { 合作阶段: spec.to, ...fields } });
  log.step('审核', { phone, result: label });
  const skipped = updated?.skippedColumns || [];
  return { skipped: Object.keys(fields).filter((k) => skipped.includes(k)) };
}

// ---------- 下单后问收货 ----------

export const ALARM_RECEIPT = 'wa-outreach:receipt-check';

/** 定时检查（chrome.alarms 每 30 分钟）：到了第 N 天就通知「该问 XX 是否收到了」，并在「待我审核」里列出来。 */
export async function receiptCheck(now = Date.now()) {
  const state = await getCoopState();
  const phones = Object.keys(state.receipt);
  if (!phones.length) return 0;
  const records = await ds.listAll();
  let fired = 0;
  for (const phone of phones) {
    const record = records.find((r) => r.手机号 === phone);
    if (!record || mapOldStage(record.合作阶段) !== COOP.ordered) {
      await setReceipt(phone, null); // 已经不是「已下单」（在飞书表格里直接改了、删了）：取消
      continue;
    }
    const { entry, fire } = receiptTick(state.receipt[phone], now);
    if (!fire) continue;
    await setReceipt(phone, entry);
    fired += 1;
    await notify(`receipt:${phone}:${entry.sent}`, `该问 ${who(record)} 是否收到了`, `下单后第 ${entry.days[entry.sent - 1]} 天（第 ${entry.sent} 次提醒）。收到了就在侧边栏把阶段改成「${COOP.received}」。`);
    log.step('提醒问收货', { phone, result: `第 ${entry.sent} 次` });
  }
  return fired;
}

/** 「待我审核」里点「已问过」：这次提醒收起来；后面还有提醒的照常，全部提醒完的删掉。 */
export async function receiptAsked(phone) {
  const state = await getCoopState();
  const entry = state.receipt[phone];
  if (!entry) return {};
  await setReceipt(phone, entry.next ? { ...entry, dueAt: 0 } : null);
  return {};
}

// ---------- AI 建议的回访（v0.17.0） ----------

/** 取消回访（我点「已回访」、发出新的草稿、对方又发来消息、阶段变了）。返回取消掉的记录。 */
export async function cancelRevisit(phone, reason = '') {
  const removed = await patchCoopState((s) => {
    const entry = s.revisit?.[phone];
    if (!entry) return { result: null };
    return { revisit: Object.fromEntries(Object.entries(s.revisit).filter(([p]) => p !== phone)), result: entry };
  });
  if (removed) log.step('取消回访', { phone, result: reason });
  return removed;
}

/** 「待我审核」里点「已回访」。 */
export async function revisitDone(phone) {
  await cancelRevisit(phone, '我点了「已回访」');
  return {};
}

/** 达人又主动发来消息：取消回访，并通知我（注明之前设了回访）。 */
export async function revisitOnMessage(phone, record) {
  const entry = await cancelRevisit(phone, '对方又发来消息');
  if (!entry) return false;
  await notify(`revisit-msg:${phone}`, `${who(record) || entry.name || phone} 又发来消息（之前设了回访）`, `原来打算 ${new Date(entry.due).toLocaleDateString('zh-CN')} 回访，回访已取消。`, { group: phone, important: true });
  return true;
}

/** 30 分钟复查（和问收货同一个闹钟）：阶段变了 / 记录没了 → 取消；到期 → 通知一次，列进「待我审核」。 */
export async function revisitCheck(now = Date.now()) {
  const state = await getCoopState();
  const phones = Object.keys(state.revisit || {});
  if (!phones.length) return 0;
  const records = await ds.listAll();
  let fired = 0;
  for (const phone of phones) {
    const entry = state.revisit[phone];
    const record = records.find((r) => r.手机号 === phone) || null;
    const t = revisitTick(entry, record ? { ...record, 合作阶段: mapOldStage(record.合作阶段) } : null, now);
    if (t.action === 'cancel') await cancelRevisit(phone, t.reason);
    else if (t.action === 'fire') {
      await patchCoopState((s) => (s.revisit?.[phone]?.at === entry.at ? { revisit: { ...s.revisit, [phone]: { ...entry, notified: true } } } : {}));
      await notify(`revisit:${phone}:${entry.at}`, `该回访 ${who(record) || entry.name}`, `AI 建议 ${entry.days} 天后回访，今天到期。处理后在侧边栏「待我审核」里点「已回访」。`);
      fired += 1;
    }
  }
  return fired;
}

// ---------- 跳到聊天 ----------

const WA_URL_PATTERN = 'https://web.whatsapp.com/*';

/** 切到 WhatsApp 网页版并打开这个号码的对话：wa-js 不刷新页面；DOM 驱动跳转 /send 链接（会刷新，所以正在发送时不跳）。 */
export async function openChat(phone, { busy = false } = {}) {
  if (!/^\d{6,15}$/.test(String(phone))) throw new Error('号码不对');
  const [tab] = await chrome.tabs.query({ url: WA_URL_PATTERN });
  if (!tab) throw new Error('没有打开 WhatsApp 网页版');
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  const settings = await getSettings();
  if (settings.sendDriver === 'wajs') {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'wa:openChat', phone }).catch((err) => ({ ok: false, error: err.message }));
    if (res?.ok) return {};
    log.warn('wa-js 打开对话失败，改用链接', res?.error || '');
  }
  if (busy) throw new Error('正在发送消息，等这一条处理完再跳转（跳转会刷新页面）');
  await chrome.tabs.update(tab.id, { url: `https://web.whatsapp.com/send?phone=${phone}` });
  return {};
}

// ---------- 人工接管 ----------

/**
 * 这位达人现在是不是人工跟进中。数据表「人工跟进」列被清空（且插件写过这一列）视为已恢复；到期自动恢复。
 */
export async function takeoverStatus(phone, record) {
  const state = await getCoopState();
  const t = state.takeover[phone];
  if (!t) return { active: false };
  const cleared = t.column && record && !String(record.人工跟进 ?? '').trim();
  const expired = t.until && t.until <= Date.now();
  if (cleared || expired) {
    await resumeTakeover(phone, { reason: cleared ? '数据表里清空了「人工跟进」' : '时间到了' });
    return { active: false };
  }
  return { active: true, until: t.until };
}

/** 开始人工接管（我在对话里手动发了消息）。 */
export async function startTakeover(phone, record, settings) {
  const until = settings.takeoverForever ? 0 : Date.now() + Math.max(1, Number(settings.takeoverHours) || 24) * 3_600_000;
  let column = false;
  if (record) {
    try {
      const updated = await ds.updateRecord(record.id, { 人工跟进: takeoverText(until) });
      column = !(updated?.skippedColumns || []).includes('人工跟进');
    } catch (err) {
      log.warn('写入「人工跟进」失败', err.message);
    }
  }
  await patchCoopState((s) => ({ takeover: { ...s.takeover, [phone]: { since: Date.now(), until, column } } }));
  await addAction({ kind: 'takeover', phone, name: who(record) || phone, label: settings.takeoverForever ? '我手动回复了，人工跟进（永久）' : `我手动回复了，人工跟进 ${settings.takeoverHours} 小时` });
  log.step('人工接管', { phone, result: until ? takeoverText(until) : '永久' });
}

/** 结束人工跟进（侧边栏 / 数据表点「结束」，或到期、或清空了列）。 */
export async function resumeTakeover(phone, { reason = '手动结束' } = {}) {
  const had = await patchCoopState((s) => {
    if (!s.takeover[phone]) return { result: false };
    const takeover = { ...s.takeover };
    delete takeover[phone];
    return { takeover, result: true };
  });
  const record = await recordByPhone(phone);
  if (record && String(record.人工跟进 ?? '').trim()) {
    await ds.updateRecord(record.id, { 人工跟进: '' }).catch((err) => log.warn('清空「人工跟进」失败', err.message));
  }
  if (had || record?.人工跟进) {
    await addAction({ kind: 'takeover', phone, name: who(record) || phone, label: `结束人工跟进（${reason}）` });
    log.step('结束人工跟进', { phone, result: reason });
  }
  return {};
}

/**
 * 内容脚本报告的「自己发出的消息」：插件刚发的不算；其余视为我手动回复 → 人工接管。
 * 返回 { takeover: true } 表示开始了人工接管（调用方要取消这个达人待发的自动回复）。
 */
export async function onOutgoing(msg) {
  const phone = asPhone(msg.phone);
  if (!phone) return { takeover: false };
  if (await consumePluginEcho(phone, msg.text, msg.msgType)) return { takeover: false };
  await aiReply.cancelPending(phone); // 我手动回复了：取消等着的 AI 判断
  await aiReply.dropDraft(phone, OUTCOME.TAKEOVER, '我在 WhatsApp 里手动回复了');
  const settings = await getSettings();
  const record = await recordByPhone(phone);
  if (settings.autoReplyOnlyKnown && !record) return { takeover: false };
  const status = await takeoverStatus(phone, record);
  if (status.active && !status.until) return { takeover: false }; // 已经是永久暂停
  await startTakeover(phone, record, settings);
  return { takeover: true };
}
