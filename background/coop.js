// 达人合作的自动化（后台）：按消息自动推进合作阶段（可撤销）、视频审核、人工接管、桌面通知。
// 状态在 shared/coop-state.js（coop_state 键）；数据表只通过 datasource/index.js 读写。
//
// 自动推进只做有把握的情况，其余由人工修改：
//   1. 消息里有 TikTok 视频链接 → 写「视频链接」，阶段改为「视频已发布」（coopOptions.video），通知我审核；
//   2. 消息里有 TikTok 主页链接或 @用户名，且当前阶段是「已建联」（first）→ 写「TK 账号」，阶段改为「有意向」（interested）；
//   3. 消息命中「收货」关键词，且当前阶段是「已寄样」（shipped）→ 阶段改为「已收货」（received）。
// 每次自动推进都记进「最近动作」和日志，侧边栏可以一键撤销。
//
// 人工接管：插件之外、我自己在对话里发出的消息（插件发的会先记在 pluginSends 里，回报时对得上就不算）
//   → 暂停对这个达人的自动回复 takeoverHours 小时（或永久），数据表「人工跟进」列写「人工跟进中（至 …）」；
//   清空这一列、或在侧边栏 / 数据表点「恢复」即恢复。
import * as ds from '../datasource/index.js';
import { coopOptions } from '../datasource/index.js';
import { getSettings } from '../shared/storage.js';
import { getCoopState, patchCoopState, addAction, consumePluginEcho, takeoverText, noteOutgoing } from '../shared/coop-state.js';
import { findTikTokVideo, findTikTokProfile, findKeyword } from '../shared/coop-detect.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('合作');

// ---------- 桌面通知 ----------

const NOTIFY_PREFIX = 'wa-outreach:';

/**
 * 弹一条桌面通知。key 相同的通知在 throttleMs 内只弹一次。没有通知权限（或在测试环境）时只记日志。
 */
export async function notify(key, title, message, { throttleMs = 0 } = {}) {
  const now = Date.now();
  const allowed = await patchCoopState((s) => {
    if (throttleMs && now - (s.notified[key] || 0) < throttleMs) return { result: false };
    const notified = Object.fromEntries(Object.entries({ ...s.notified, [key]: now }).filter(([, t]) => now - t < 7 * 86_400_000));
    return { notified, result: true };
  });
  if (!allowed) return false;
  log.step('桌面通知', { result: title });
  if (!globalThis.chrome?.notifications?.create) return true;
  try {
    await chrome.notifications.create(`${NOTIFY_PREFIX}${key}:${now}`, {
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

/** 点通知：切到 WhatsApp 网页版。 */
export async function onNotificationClicked(id) {
  if (!String(id).startsWith(NOTIFY_PREFIX)) return;
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  }
  chrome.notifications.clear(id).catch(() => {});
}

const who = (r) => r?.客户名 || r?.手机号 || '';

// ---------- 自动推进 ----------

/**
 * 按这条消息自动推进合作阶段。返回推进后的记录（没推进就原样返回）。
 */
export async function autoAdvance(record, text, settings) {
  if (!record || !settings.autoAdvanceEnabled) return record;
  const co = coopOptions(settings);
  const stage = String(record.合作阶段 ?? '').trim();
  let fields = null;
  let label = '';
  let reviewNeeded = false;
  const video = findTikTokVideo(text);
  if (video && co.video && stage !== co.done) {
    fields = { 视频链接: video };
    if (stage !== co.video) fields.合作阶段 = co.video;
    if (String(record.视频审核结果 ?? '').trim()) fields.视频审核结果 = '';
    label = stage === co.video ? '收到新的视频链接' : `收到视频链接：${stage || '空'} → ${co.video}`;
    reviewNeeded = true;
  } else if (!video && co.first && co.interested && stage === co.first) {
    const profile = findTikTokProfile(text);
    if (profile) {
      fields = { 'TK 账号': profile, 合作阶段: co.interested };
      label = `收到 TikTok 账号 ${profile}：${co.first} → ${co.interested}`;
    }
  }
  if (!fields && co.shipped && co.received && stage === co.shipped) {
    const kw = findKeyword(text, settings.receivedKeywords);
    if (kw) {
      fields = { 合作阶段: co.received };
      label = `收到「${kw}」：${co.shipped} → ${co.received}`;
    }
  }
  if (!fields) return record;
  const prev = Object.fromEntries(Object.keys(fields).map((k) => [k, record[k] ?? '']));
  let updated;
  try {
    updated = await ds.updateRecord(record.id, fields);
  } catch (err) {
    log.warn('自动推进阶段失败', err.message);
    return record;
  }
  const skipped = updated?.skippedColumns || [];
  const wrote = Object.fromEntries(Object.entries(fields).filter(([k]) => !skipped.includes(k)));
  if (!Object.keys(wrote).length) return record;
  await addAction({ kind: 'stage', phone: record.手机号, name: who(record), label, prev, next: wrote });
  log.step('自动推进合作阶段', { phone: record.手机号, result: label });
  if (reviewNeeded) {
    await notify(`video:${record.手机号}`, '达人发来了视频，请审核', `${who(record)}：${video}\n在侧边栏「待审核视频」里核对 @品牌账号、品牌标签和合作标注。`);
  }
  return { ...record, ...updated };
}

async function recordByPhone(phone) {
  return (await ds.listAll()).find((r) => r.手机号 === phone) || null;
}

/** 撤销一条最近动作（阶段推进、视频审核）：把那几列改回原来的值。 */
export async function undoAction(id) {
  const state = await getCoopState();
  const action = state.actions.find((a) => a.id === id);
  if (!action) throw new Error('找不到这条动作（可能已经太旧了）');
  if (action.undone) throw new Error('这条已经撤销过了');
  if (!action.prev) throw new Error('这条动作不能撤销');
  const record = await recordByPhone(action.phone);
  if (!record) throw new Error('数据表里找不到这位达人了');
  await ds.updateRecord(record.id, action.prev);
  await patchCoopState((s) => ({ actions: s.actions.map((a) => (a.id === id ? { ...a, undone: true } : a)) }));
  log.step('撤销动作', { phone: action.phone, result: action.label });
  return {};
}

/** 视频审核：pass → 视频审核结果「通过」、阶段改为「已完成」；否则「需修改」。 */
export async function reviewVideo({ phone, pass }) {
  const settings = await getSettings();
  const co = coopOptions(settings);
  const record = await recordByPhone(phone);
  if (!record) throw new Error('数据表里找不到这位达人');
  const fields = pass ? { 视频审核结果: '通过', ...(co.done ? { 合作阶段: co.done } : {}) } : { 视频审核结果: '需修改' };
  const prev = Object.fromEntries(Object.keys(fields).map((k) => [k, record[k] ?? '']));
  await ds.updateRecord(record.id, fields);
  const label = pass ? `视频审核通过${co.done ? `：${record.合作阶段 || '空'} → ${co.done}` : ''}` : '视频需要修改';
  await addAction({ kind: 'review', phone, name: who(record), label, prev, next: fields });
  log.step('视频审核', { phone, result: label });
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
    await resumeTakeover(phone, { reason: cleared ? '数据表里清空了「人工跟进」' : '暂停时间到了' });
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
  await addAction({ kind: 'takeover', phone, name: who(record) || phone, label: settings.takeoverForever ? '我手动回复了，暂停自动回复（永久）' : `我手动回复了，暂停自动回复 ${settings.takeoverHours} 小时` });
  log.step('人工接管，暂停自动回复', { phone, result: until ? takeoverText(until) : '永久' });
}

/** 恢复自动回复（侧边栏 / 数据表点「恢复」，或到期、或清空了列）。 */
export async function resumeTakeover(phone, { reason = '手动恢复' } = {}) {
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
    await addAction({ kind: 'takeover', phone, name: who(record) || phone, label: `恢复自动回复（${reason}）` });
    log.step('恢复自动回复', { phone, result: reason });
  }
  return {};
}

/**
 * 内容脚本报告的「自己发出的消息」：插件刚发的不算；其余视为我手动回复 → 人工接管。
 * 返回 { takeover: true } 表示开始了人工接管（调用方要取消这个达人待发的自动回复）。
 */
export async function onOutgoing(msg) {
  const phone = String(msg.phone || '');
  if (!phone) return { takeover: false };
  await noteOutgoing(phone, Number(msg.at) > 0 ? Math.min(Number(msg.at), Date.now()) : Date.now()); // 插件发的和我手动发的都算（回复后跟进从这里算起）
  if (await consumePluginEcho(phone, msg.text, msg.type)) return { takeover: false };
  const settings = await getSettings();
  const record = await recordByPhone(phone);
  if (settings.autoReplyOnlyKnown && !record) return { takeover: false };
  const status = await takeoverStatus(phone, record);
  if (status.active && !status.until) return { takeover: false }; // 已经是永久暂停
  await startTakeover(phone, record, settings);
  return { takeover: true };
}
