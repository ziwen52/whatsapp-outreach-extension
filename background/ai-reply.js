// AI 判断 + 写回复（v0.16.0）：只在「测试对话框」和「影子模式」里真正调用，不对达人发送任何消息、不改数据表。
//
// 分工：插件收发消息、读写数据、调用前把关、准备材料、校验 AI 输出、执行和记录；MiniMax 只判断意向和下一步、写回复文字。
//
// 真实消息（wa-js 收到达人消息，background/autoreply.js 调 onIncoming）：
//   调用前把关（aiEligibility：AI 开着且同意过、在数据表里、不在黑名单、不在人工跟进、账号没被封、合作阶段 talker 是 ai）
//   → 影子模式没开：只写一行调试日志「符合 AI 处理条件，但影子模式没开」
//   → 开了：等对方最后一条消息后 2 分钟没有新消息再调用（ai_pending + 闹钟 ALARM_AI），期间我手动回复了就取消（cancelPending）
//   → 到点再把关一次 → 读最近 20 条聊天 → 调 AI（失败或超时重试 1 次）→ 校验 → 只写 AI 日志（ai_log）和最近一次判断（ai_state.latest）。
// 调试日志（logs）仍然不记消息内容；AI 日志为了复盘回复质量单独保存消息摘要和回复文字，只存在本机。
import * as ds from '../datasource/index.js';
import { mapOldStage, intentOptions, normalizeIntent } from '../datasource/index.js';
import { KEYS, get, update, withLock, getSettings } from '../shared/storage.js';
import { patchAiState } from '../shared/ai.js';
import { getRules } from '../shared/ai-rules.js';
import { buildSystem, buildMaterial, validateOutput, aiTargets, placeholderValues, checkOptions, assetsFromLibrary, aiEligibility, mergeDue, MERGE_WAIT_MS, AI_SKIP, aiStatusText } from '../shared/ai-reply.js';
import { brandOf, getLibrary } from '../shared/scripts.js';
import { blacklistSet } from '../shared/blacklist.js';
import { withTimeout } from '../content/drivers/common.js';
import { callAi } from './ai.js';
import { getRunState } from './queue.js';
import * as coop from './coop.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI回复');

export const ALARM_AI = 'wa-outreach:ai-due';
export const AI_LOG_MAX = 1000;
const LATEST_MAX = 500;
const REPLY_MAX_TOKENS = 4000; // 思考也算在里面（MiniMax），太小会截断成空回复
const SOURCE = Object.freeze({ TEST: '测试', SHADOW: '影子' });

// ---------- AI 日志 ----------

export async function getAiLog() {
  const list = await get(KEYS.AI_LOG, []);
  return Array.isArray(list) ? list : [];
}
function appendLog(entry) {
  return update(KEYS.AI_LOG, [], (list) => ({ value: [...(Array.isArray(list) ? list : []), entry].slice(-AI_LOG_MAX), result: entry }));
}
export async function clearAiLog() {
  await update(KEYS.AI_LOG, [], () => ({ value: [], result: null }));
  log.step('清空 AI 日志');
  return {};
}
/** 侧边栏「当前对话」：这位达人最近一次 AI 判断（影子模式）。 */
export async function latestFor(phone) {
  const st = await get(KEYS.AI_STATE, {});
  return st?.latest?.[phone] || null;
}
function saveLatest(phone, summary) {
  return patchAiState((s) => {
    const latest = { ...(s.latest || {}), [phone]: summary };
    const keys = Object.keys(latest);
    if (keys.length > LATEST_MAX) {
      keys.sort((a, b) => (latest[a].at || 0) - (latest[b].at || 0));
      for (const k of keys.slice(0, keys.length - LATEST_MAX)) delete latest[k];
    }
    return { latest };
  });
}

// ---------- 读材料 ----------

async function whatsappTab() {
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  return tab || null;
}

/** 实时读最近的聊天（wa-js，只读）：[{ fromMe, at, type, text }]。 */
async function readChat(phone, limit = 20) {
  const tab = await whatsappTab();
  if (!tab) throw new Error('没有打开 WhatsApp 网页版');
  const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:recentMessages', phone, limit, driver: 'wajs' }), 60_000, 'WhatsApp 页面 60 秒没有响应');
  if (!res?.ok) throw new Error(res?.error || '读取聊天记录失败');
  return res.messages || [];
}

async function context(record, settings) {
  const brand = brandOf(record, settings);
  const library = await getLibrary(settings);
  const assets = assetsFromLibrary(library.items);
  return { brand, assets, values: placeholderValues(brand) };
}

/** 跑一次：拼材料 → 调 AI → 校验。不写任何东西（调用方决定写日志）。 */
async function runOnce({ record, stage, intent, messages, settings, signals = {}, now = new Date() }) {
  const rules = await getRules();
  const { brand, assets, values } = await context(record, settings);
  const options = intentOptions(settings);
  const system = buildSystem({ judgeRules: rules.judge, replyRules: rules.reply, stage });
  const material = buildMaterial({ stage, intent, intentOptions: options, record, signals, brand, assets, messages, now });
  const input = JSON.stringify(material, null, 1);
  const base = { rulesVersion: rules.version, material: { system, user: input }, assets };
  try {
    const out = await callAi({ purpose: 'AI 判断', system, input, json: true, maxTokens: REPLY_MAX_TOKENS, retries: 1 }, settings);
    const v = validateOutput(out.json, {
      intentOptions: options,
      allowedStages: aiTargets(stage),
      assetIds: assets.map((a) => a.id),
      values,
      orderedAt: record?.下单时间,
      now,
      checks: checkOptions(settings),
    });
    return { ...base, ok: v.ok, errors: v.errors, out: v.out, final: v.final, text: out.text, reasoning: out.reasoning || '', ms: out.ms, usage: out.usage, model: out.model, attempts: out.attempts };
  } catch (err) {
    return { ...base, ok: false, errors: [`AI 请求失败：${err.message}`], out: null, final: { action: 'handoff', reply: '', images: [], intent: '', stage: '', receivedDate: '', revisitDays: null }, text: '', reasoning: '', ms: err.ms || 0, usage: err.usage || { input: 0, output: 0 }, model: '', failed: true };
  }
}

function logEntry({ source, phone, record, stage, messages, res }) {
  const lastMsg = [...(messages || [])].reverse().find((m) => !m.fromMe);
  return {
    at: Date.now(),
    source,
    phone4: phone ? String(phone).slice(-4) : '',
    name: String(record?.客户名 ?? '').trim(),
    stage,
    lastMsg: String(lastMsg?.text || (lastMsg ? `[${lastMsg.type}]` : '')).slice(0, 200),
    intent: res.out?.intent ?? '',
    stageOut: res.out?.stage ?? '',
    action: res.out?.action ?? '',
    finalAction: res.final.action,
    reason: res.out?.reason ?? '',
    aiReply: String(res.out?.reply ?? '').slice(0, 2000),
    reply: res.final.reply,
    images: res.final.images,
    receivedDate: res.final.receivedDate,
    revisitDays: res.final.revisitDays,
    ok: res.ok,
    errors: res.errors,
    rulesVersion: res.rulesVersion,
    ms: res.ms,
    tokens: res.usage,
    model: res.model,
  };
}

// ---------- 测试对话框 ----------

/**
 * 设置页「运行」：用粘贴的对话或载入的当前对话跑一次。计入每日上限和 token 统计，写 AI 日志（来源「测试」），不写数据表、不发消息。
 * p：{ stage, intent, brand（品牌名，可空）, messages, name }
 */
export async function runTest(p) {
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error('AI 助手没有开启：先在上面开启并保存');
  if (!settings.aiDataConsentAt) throw new Error('还没有同意把达人消息发给 AI 服务商：在上面重新开启 AI 助手并同意');
  const stage = mapOldStage(String(p?.stage ?? ''));
  if (!stage) throw new Error('请选择合作阶段');
  const messages = Array.isArray(p?.messages) ? p.messages.slice(-20) : [];
  if (!messages.length) throw new Error('没有对话内容');
  const record = { 客户名: String(p?.name ?? '').trim(), 合作品牌: String(p?.brand ?? '').trim(), 合作阶段: stage, 意向: p?.intent || '', 下单时间: String(p?.orderedAt ?? '') };
  const res = await runOnce({ record, stage, intent: normalizeIntent(p?.intent), messages, settings });
  const entry = logEntry({ source: SOURCE.TEST, phone: '', record, stage, messages, res });
  await appendLog(entry);
  log.step('AI 测试', { result: `${stage}：${res.final.action}${res.ok ? '' : `（校验没通过 ${res.errors.length} 条）`}` });
  return {
    ...res,
    // 选中的图片：素材编号 → 图片 id（页面上显示缩略图）
    imagesDetail: res.final.images.map((id) => ({ id, name: res.assets.find((a) => a.id === id)?.name || id, images: res.assets.find((a) => a.id === id)?.images || [] })),
    assets: undefined,
  };
}

/** 「载入当前 WhatsApp 对话」：只读，返回客户名、合作阶段、意向、合作品牌、下单时间和最近 20 条消息。 */
export async function loadCurrentChat() {
  const tab = await whatsappTab();
  if (!tab) throw new Error('没有打开 WhatsApp 网页版');
  const cur = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:currentChat', driver: 'wajs' }), 15_000, 'WhatsApp 页面没有响应');
  const phone = /^\d{8,15}$/.test(String(cur?.phone ?? '')) ? cur.phone : '';
  if (!phone) throw new Error('认不出当前对话的号码：先在 WhatsApp 里打开一个单聊对话（wa-js 驱动）');
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  const messages = await readChat(phone, 20);
  return {
    name: record?.客户名 || cur?.name || '',
    stage: mapOldStage(record?.合作阶段 || ''),
    intent: record?.意向 || '',
    brand: record?.合作品牌 || '',
    orderedAt: record?.下单时间 || '',
    messages: messages.map((m) => ({ fromMe: Boolean(m.fromMe), at: m.at, type: m.type || 'chat', text: String(m.text ?? '') })),
    inTable: Boolean(record),
  };
}

// ---------- 真实消息：把关、合并等待、影子模式 ----------

async function eligibility(phone, record, settings) {
  return aiEligibility({
    aiEnabled: settings.aiEnabled,
    consent: Boolean(settings.aiDataConsentAt),
    inTable: Boolean(record),
    blacklisted: (await blacklistSet()).has(phone),
    blocked: Boolean((await getRunState()).blocked),
    takeover: record ? (await coop.takeoverStatus(phone, record)).active : false,
    stage: mapOldStage(record?.合作阶段 || ''),
  });
}

const notedAt = new Map(); // 「影子模式没开」「AI 不处理」的日志每人 2 分钟写一次（只是调试日志，不需要持久）
function noteOnce(phone, action, result = '') {
  const key = `${action}|${phone}`;
  if (Date.now() - (notedAt.get(key) || 0) <= MERGE_WAIT_MS) return;
  notedAt.set(key, Date.now());
  log.step(action, { phone, result });
}

/**
 * autoreply.js 提前返回（等我审核、重复链接）时：影子模式开着就写「AI 不处理」，AI 开着就返回给「最近」用的文字（否则空）。
 */
export function skipEarly(phone, reason, settings) {
  if (settings?.aiShadowMode) noteOnce(phone, 'AI 不处理', reason);
  return settings?.aiEnabled ? aiStatusText({ reason }) : '';
}

/** 侧边栏「当前对话」：这位达人现在能不能被 AI 处理（和真实消息用同一套条件）。 */
export async function statusFor(phone, given = null) {
  const settings = await getSettings();
  // 侧边栏已经读过记录（飞书数据源时不用每次轮询都再读整张表）
  const record = given && given.手机号 === phone ? given : phone ? (await ds.listAll()).find((r) => r.手机号 === phone) || null : null;
  const e = await eligibility(phone, record, settings);
  return { aiEnabled: Boolean(settings.aiEnabled), shadow: Boolean(settings.aiShadowMode), ok: e.ok, reason: e.reason };
}

async function scheduleAlarm() {
  const pending = await get(KEYS.AI_PENDING, {});
  const dues = Object.values(pending || {}).map((p) => Number(p.due)).filter(Number.isFinite);
  if (!dues.length) return chrome.alarms.clear(ALARM_AI);
  chrome.alarms.create(ALARM_AI, { when: Math.max(Date.now() + 1000, Math.min(...dues)) });
}

/**
 * 收到达人消息（autoreply.js 在识别规则之后调用）：符合条件就排进 2 分钟合并等待。
 * 返回 { scheduled, reason, aiEnabled }（reason 是 AI_SKIP 里的中文，侧边栏「最近」显示）。
 * 影子模式开着却没排进等待时写一行「AI 不处理」（每人 2 分钟最多一次，只记后四位和原因）。
 */
export async function onIncoming(phone, record, at = Date.now()) {
  try {
    const settings = await getSettings();
    const aiEnabled = Boolean(settings.aiEnabled);
    const e = await eligibility(phone, record, settings);
    if (!e.ok) {
      if (settings.aiShadowMode) noteOnce(phone, 'AI 不处理', e.reason);
      return { scheduled: false, reason: e.reason, aiEnabled };
    }
    if (!settings.aiShadowMode) {
      noteOnce(phone, '符合 AI 处理条件，但影子模式没开');
      return { scheduled: false, reason: AI_SKIP.SHADOW_OFF, aiEnabled };
    }
    const due = mergeDue(Math.max(at, Date.now()));
    await update(KEYS.AI_PENDING, {}, (p) => ({ value: { ...(p || {}), [phone]: { due, at } }, result: null }));
    await scheduleAlarm();
    return { scheduled: true, due, aiEnabled };
  } catch (err) {
    log.step('安排 AI 判断失败', { phone, result: err.message, level: 'error' });
    return { scheduled: false, reason: `出错：${err.message}`, aiEnabled: true };
  }
}

/** 我手动回复了：取消这位达人的合并等待。 */
export async function cancelPending(phone) {
  const removed = await update(KEYS.AI_PENDING, {}, (p) => {
    const next = { ...(p || {}) };
    const had = phone in next;
    delete next[phone];
    return { value: next, result: had };
  });
  if (removed) {
    log.step('我手动回复了，取消 AI 判断', { phone });
    await scheduleAlarm();
  }
  return removed;
}

/** 闹钟：处理到点的号码（再把关一次 → 影子模式调用 AI → 只写 AI 日志）。 */
export function runDue() {
  return withLock('wa-outreach:ai-reply', async () => {
    const now = Date.now();
    const due = await update(KEYS.AI_PENDING, {}, (p) => {
      const next = { ...(p || {}) };
      const ready = Object.keys(next).filter((k) => Number(next[k].due) <= now);
      for (const k of ready) delete next[k];
      return { value: next, result: ready };
    });
    for (const phone of due) {
      try {
        await runShadow(phone);
      } catch (err) {
        log.step('影子模式 AI 判断出错', { phone, result: err.message, level: 'error' });
      }
    }
    await scheduleAlarm();
  });
}

async function runShadow(phone) {
  const settings = await getSettings();
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  const e = await eligibility(phone, record, settings);
  if (!e.ok) return log.step('到点不再调用 AI', { phone, result: e.reason });
  if (!settings.aiShadowMode) return log.step('到点不再调用 AI', { phone, result: '影子模式已关闭' });
  const stage = mapOldStage(record.合作阶段);
  let messages;
  try {
    messages = await readChat(phone, 20);
  } catch (err) {
    return log.step('影子模式读不到聊天记录，跳过', { phone, result: err.message, level: 'warn' });
  }
  const signals = (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[phone]?.signals || {};
  const res = await runOnce({ record, stage, intent: normalizeIntent(record.意向), messages, settings, signals });
  const entry = logEntry({ source: SOURCE.SHADOW, phone, record, stage, messages, res });
  await appendLog(entry);
  await saveLatest(phone, { at: entry.at, stage, intent: entry.intent, stageOut: entry.stageOut, action: entry.finalAction, aiAction: entry.action, reason: entry.reason, reply: entry.reply || entry.aiReply, ok: entry.ok, errors: entry.errors.slice(0, 3) });
  log.step('影子模式 AI 判断', { phone, result: `${stage}：${res.final.action}${res.ok ? '' : `（校验没通过：${res.errors.length} 条）`}，只写 AI 日志，不发送` });
}

// ---------- 测试用例 ----------

export async function getTests() {
  const list = await get(KEYS.AI_TESTS, []);
  return Array.isArray(list) ? list : [];
}
export function saveTest(t) {
  const item = {
    id: String(t?.id || `t_${Date.now().toString(36)}`),
    name: String(t?.name ?? '').trim().slice(0, 60) || '未命名用例',
    stage: String(t?.stage ?? ''),
    intent: String(t?.intent ?? ''),
    brand: String(t?.brand ?? ''),
    conversation: String(t?.conversation ?? '').slice(0, 10000),
    expectAction: String(t?.expectAction ?? ''),
    expectIntent: String(t?.expectIntent ?? ''),
  };
  return update(KEYS.AI_TESTS, [], (list) => {
    const arr = Array.isArray(list) ? list.filter((x) => x.id !== item.id) : [];
    return { value: [...arr, item].slice(-200), result: item };
  });
}
export function deleteTest(id) {
  return update(KEYS.AI_TESTS, [], (list) => ({ value: (Array.isArray(list) ? list : []).filter((x) => x.id !== id), result: {} }));
}
