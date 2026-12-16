// AI 判断 + 写回复（v0.16.0 测试对话框、影子模式；v0.17.0 草稿确认）。
// AI 永远不直接发消息、不直接改表格：影子模式只写 AI 日志；草稿确认模式把写好的回复放进侧边栏，
// 我确认后才经过 autoreply.queueReply(manual) 发送，勾选的建议经过 changeStage(by: ai) / updateRecord 写表。
//
// 分工：插件收发消息、读写数据、调用前把关、准备材料、校验 AI 输出、执行和记录；MiniMax 只判断下一步、写回复文字。
//
// 真实消息（wa-js 收到达人消息，background/autoreply.js 调 onIncoming）：
//   调用前把关（aiEligibility：AI 开着且同意过、在数据表里、不在黑名单、不在人工跟进、账号没被封、合作阶段 talker 是 ai）
//   → AI 工作模式「关闭」：只写一行调试日志「符合 AI 处理条件，但 AI 工作模式是关闭」
//   → 影子模式 / 草稿确认：等对方最后一条消息后 2 分钟没有新消息再调用（ai_pending + 闹钟 ALARM_AI），期间我手动回复了就取消（cancelPending）
//   → 到点再把关一次 → 读最近 20 条聊天 → 调 AI（失败或超时重试 1 次）→ 校验
//   → 影子模式：只写 AI 日志（ai_log）和最近一次判断（ai_state.latest）；
//   → 草稿确认：reply 生成草稿（ai_drafts）并通知我；handoff / 校验没通过 → 「需要你处理」并通知；wait 只写日志。
// 草稿作废：对方又发来消息（标「已过时」，2 分钟后重新生成替换）、我手动回复（coop.onOutgoing → dropDraft）、
//   不再符合条件（不在表、黑名单、人工跟进、阶段不由 AI 负责：侧边栏读取、发送前、30 分钟复查时 sweepDrafts）。
// 调试日志（logs）仍然不记消息内容；AI 日志为了复盘回复质量单独保存消息摘要和回复文字，只存在本机。
import * as ds from '../datasource/index.js';
import { mapOldStage, WANTED_COL } from '../datasource/index.js';
import { KEYS, get, update, withLock, getSettings } from '../shared/storage.js';
import { BY, canChangeStage, normalizeStatus, REVIEW, REVIEW_COLUMNS, AI_INIT_TARGETS } from '../datasource/index.js';
import { draftFromResult, draftInvalidReason, isEdited, planApply, makeRevisit, outcomeOf, DRAFT_KIND, DRAFT_STATUS, DRAFT_EVENT, OUTCOME } from '../shared/ai-drafts.js';
import { addAction, patchCoopState } from '../shared/coop-state.js';
import { logEvent, EVENT } from '../shared/events.js';
import { patchAiState } from '../shared/ai.js';
import { getRules } from '../shared/ai-rules.js';
import { buildSystem, buildMaterial, validateOutput, aiTargets, placeholderValues, checkOptions, assetsFromLibrary, aiEligibility, initEligibility, aiChatLimit, AI_INIT_CHAT, mergeDue, MERGE_WAIT_MS, AI_SKIP, aiStatusText, AI_MODE, aiModeOf, instructionEligibility, AI_NOTE_MAX } from '../shared/ai-reply.js';
import { scanPhone } from './history-scan.js';
import { brandOf, getLibrary } from '../shared/scripts.js';
import { blacklistSet } from '../shared/blacklist.js';
import { withTimeout } from '../content/drivers/common.js';
import { callAi } from './ai.js';
import { getRunState } from './queue.js';
import * as coop from './coop.js';
import { queueReply } from './autoreply.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI回复');

export const ALARM_AI = 'wa-outreach:ai-due';
export const AI_LOG_MAX = 1000;
const LATEST_MAX = 500;
const REPLY_MAX_TOKENS = 4000; // 思考也算在里面（MiniMax），太小会截断成空回复
const SOURCE = Object.freeze({ TEST: '测试', SHADOW: '影子', DRAFT: '草稿', INIT: '补判', INSTRUCTION: '指令' });
const SENDING_STUCK_MS = 10 * 60_000; // 「发送中」超过 10 分钟没有结果：按「可能已发出」处理，等我核对

// ---------- AI 日志 ----------

export async function getAiLog() {
  const list = await get(KEYS.AI_LOG, []);
  return Array.isArray(list) ? list : [];
}
function appendLog(entry) {
  return update(KEYS.AI_LOG, [], (list) => ({ value: [...(Array.isArray(list) ? list : []), entry].slice(-AI_LOG_MAX), result: entry }));
}
/** 更新一条 AI 日志（草稿的最终结果）。找不到（已经被挤掉）就算了。 */
function updateLog(id, patch) {
  if (!id) return Promise.resolve(false);
  return update(KEYS.AI_LOG, [], (list) => {
    const arr = Array.isArray(list) ? list : [];
    const i = arr.findIndex((e) => e.id === id);
    if (i < 0) return { value: arr, result: false };
    const next = [...arr];
    next[i] = { ...arr[i], ...patch };
    return { value: next, result: true };
  });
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

/** 实时读最近的聊天（wa-js，只读）：[{ fromMe, at, type, text }]。扫描聊天历史（history-scan.js）也用。 */
export async function readChat(phone, limit = 20, chatId = '') {
  const tab = await whatsappTab();
  if (!tab) throw new Error('没有打开 WhatsApp 网页版');
  const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:recentMessages', phone, chatId, limit, driver: 'wajs' }), 60_000, 'WhatsApp 页面 60 秒没有响应');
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
async function runOnce({ record, stage, messages, settings, signals = {}, now = new Date(), init = false, instruction = '', note }) {
  const rules = await getRules();
  const { brand, assets, values } = await context(record, settings);
  // 给 AI 的备注（v0.18.1）：这位达人的所有调用都带上（测试对话框没有号码，不带）
  if (note === undefined) note = record?.手机号 ? (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[record.手机号]?.aiNote || '' : '';
  const system = buildSystem({ judgeRules: rules.judge, replyRules: rules.reply, stage, init, instruction });
  const chatLimit = init ? AI_INIT_CHAT : aiChatLimit(settings);
  const material = buildMaterial({ stage, record, signals, brand, assets, messages, now, chatLimit, init, instruction, note });
  const input = JSON.stringify(material, null, 1);
  const base = { rulesVersion: rules.version, material: { system, user: input }, assets, instruction: String(instruction ?? '').trim(), note: String(note ?? '').trim() };
  try {
    const out = await callAi({ purpose: init ? 'AI 补判' : instruction ? 'AI 指令' : 'AI 判断', system, input, json: true, maxTokens: REPLY_MAX_TOKENS, retries: 1 }, settings);
    const v = validateOutput(out.json, {
      init,
      allowedStages: init ? [...AI_INIT_TARGETS] : aiTargets(stage),
      assetIds: assets.map((a) => a.id),
      values,
      orderedAt: record?.下单时间,
      now,
      checks: checkOptions(settings),
    });
    return { ...base, ok: v.ok, errors: v.errors, out: v.out, final: v.final, text: out.text, reasoning: out.reasoning || '', ms: out.ms, usage: out.usage, model: out.model, attempts: out.attempts };
  } catch (err) {
    return { ...base, ok: false, errors: [`AI 请求失败：${err.message}`], out: null, final: { action: 'handoff', reply: '', images: [], wantedProduct: '', stage: '', receivedDate: '', revisitDays: null, signupClaimed: false, reviews: {} }, text: '', reasoning: '', ms: err.ms || 0, usage: err.usage || { input: 0, output: 0 }, model: '', failed: true };
  }
}

function logEntry({ source, phone, record, stage, messages, res }) {
  const lastMsg = [...(messages || [])].reverse().find((m) => !m.fromMe);
  return {
    id: `l_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: Date.now(),
    source,
    phone4: phone ? String(phone).slice(-4) : '',
    name: String(record?.客户名 ?? '').trim(),
    stage,
    lastMsg: String(lastMsg?.text || (lastMsg ? `[${lastMsg.type}]` : '')).slice(0, 200),
    wantedProduct: res.final.wantedProduct || '', // v0.18.2（以前的记录有 intent，保留原值）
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
    instruction: res.instruction || '', // 我的指令（v0.18.1，只有「让 AI 写一条」有）
    note: res.note || '', // 当时给 AI 的备注
  };
}

// ---------- 测试对话框 ----------

/**
 * 设置页「运行」：用粘贴的对话或载入的当前对话跑一次。计入每日上限和 token 统计，写 AI 日志（来源「测试」），不写数据表、不发消息。
 * p：{ stage, brand（品牌名，可空）, messages, name }
 */
export async function runTest(p) {
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error('AI 助手没有开启：先在上面开启并保存');
  if (!settings.aiDataConsentAt) throw new Error('还没有同意把达人消息发给 AI 服务商：在上面重新开启 AI 助手并同意');
  const stage = mapOldStage(String(p?.stage ?? ''));
  if (!stage) throw new Error('请选择合作阶段');
  const messages = Array.isArray(p?.messages) ? p.messages.slice(-20) : [];
  if (!messages.length) throw new Error('没有对话内容');
  const record = { 客户名: String(p?.name ?? '').trim(), 合作品牌: String(p?.brand ?? '').trim(), 合作阶段: stage, 下单时间: String(p?.orderedAt ?? '') };
  const res = await runOnce({ record, stage, messages, settings });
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

/** 「载入当前 WhatsApp 对话」：只读，返回客户名、合作阶段、合作品牌、下单时间和最近 20 条消息。 */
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
    brand: record?.合作品牌 || '',
    orderedAt: record?.下单时间 || '',
    messages: messages.map((m) => ({ fromMe: Boolean(m.fromMe), at: m.at, type: m.type || 'chat', text: String(m.text ?? '') })),
    inTable: Boolean(record),
  };
}

// ---------- 真实消息：把关、合并等待、影子模式 ----------

/** 人工跟进中也生成草稿 / 影子判断（v0.18.0，设置 aiDraftDuringTakeover，默认开；工作模式关闭时不算）。 */
const takeoverAllowed = (settings) => settings.aiDraftDuringTakeover !== false && aiModeOf(settings) !== AI_MODE.OFF;

async function eligibility(phone, record, settings) {
  return aiEligibility({
    aiEnabled: settings.aiEnabled,
    consent: Boolean(settings.aiDataConsentAt),
    inTable: Boolean(record),
    blacklisted: (await blacklistSet()).has(phone),
    blocked: Boolean((await getRunState()).blocked),
    takeover: record ? (await coop.takeoverStatus(phone, record)).active : false,
    takeoverAllowed: takeoverAllowed(settings),
    stage: mapOldStage(record?.合作阶段 || ''),
  });
}

async function initCheck(phone, record, settings) {
  return initEligibility({
    aiEnabled: settings.aiEnabled,
    consent: Boolean(settings.aiDataConsentAt),
    stage: mapOldStage(record?.合作阶段 || ''),
    status: normalizeStatus(record?.状态),
    blacklisted: (await blacklistSet()).has(phone),
    blocked: Boolean((await getRunState()).blocked),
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
  if (aiModeOf(settings) !== AI_MODE.OFF) noteOnce(phone, 'AI 不处理', reason);
  return settings?.aiEnabled ? aiStatusText({ reason }) : '';
}

/** 侧边栏「当前对话」：这位达人现在能不能被 AI 处理（和真实消息用同一套条件）。 */
export async function statusFor(phone, given = null) {
  const settings = await getSettings();
  // 侧边栏已经读过记录（飞书数据源时不用每次轮询都再读整张表）
  const record = given && given.手机号 === phone ? given : phone ? (await ds.listAll()).find((r) => r.手机号 === phone) || null : null;
  const e = await eligibility(phone, record, settings);
  return { aiEnabled: Boolean(settings.aiEnabled), mode: aiModeOf(settings), ok: e.ok, reason: e.reason };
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
export async function onIncoming(phone, record, at = Date.now(), chatId = '') {
  try {
    const settings = await getSettings();
    const aiEnabled = Boolean(settings.aiEnabled);
    const mode = aiModeOf(settings);
    // 我让 AI 写的草稿（v0.18.1）：对方又发来消息就标「已过时」（我可以用同一条指令重新生成），不跟着 AI 处理条件作废
    const mine = (await getDrafts())[phone];
    if (mine?.manual) {
      const bad = draftInvalidReason({ inTable: Boolean(record), blacklisted: (await blacklistSet()).has(phone), manual: true });
      if (bad) await dropDraft(phone, OUTCOME.INELIGIBLE, bad);
      else await markStale(phone);
    }
    // 合作阶段为空的老联系人（v0.18.0）：影子 / 草稿模式下自动 AI 补判一次（我忽略过的不再自动补判）
    if (record && !mapOldStage(record.合作阶段) && mode !== AI_MODE.OFF) {
      const ic = await initCheck(phone, record, settings);
      const ignored = (await get(KEYS.AI_INIT_IGNORED, {}))?.[phone];
      const done = (await getInits())[phone];
      if (ic.ok && !ignored && !done) {
        const due = mergeDue(Math.max(at, Date.now()));
        await update(KEYS.AI_PENDING, {}, (p) => ({ value: { ...(p || {}), [phone]: { due, at, chatId: chatId || p?.[phone]?.chatId || '', kind: 'init' } }, result: null }));
        await scheduleAlarm();
        return { scheduled: true, due, aiEnabled, init: true };
      }
    }
    const e = await eligibility(phone, record, settings);
    const hasDraft = Boolean((await getDrafts())[phone]) && !mine?.manual;
    if (!e.ok) {
      if (mode !== AI_MODE.OFF) noteOnce(phone, 'AI 不处理', e.reason);
      if (hasDraft) await dropDraft(phone, OUTCOME.INELIGIBLE, e.reason);
      return { scheduled: false, reason: e.reason, aiEnabled };
    }
    if (mode === AI_MODE.OFF) {
      noteOnce(phone, '符合 AI 处理条件，但 AI 工作模式是关闭');
      if (hasDraft) await dropDraft(phone, OUTCOME.INELIGIBLE, AI_SKIP.MODE_OFF);
      return { scheduled: false, reason: AI_SKIP.MODE_OFF, aiEnabled };
    }
    // 对方又发来消息：旧草稿标「已过时」，到点重新生成后替换（影子模式不会生成新草稿，旧的直接作废）
    if (hasDraft) {
      if (mode === AI_MODE.DRAFT) await markStale(phone);
      else await dropDraft(phone, OUTCOME.REPLACED, '对方又发来消息（当前是影子模式）');
    }
    const due = mergeDue(Math.max(at, Date.now()));
    await update(KEYS.AI_PENDING, {}, (p) => ({ value: { ...(p || {}), [phone]: { due, at, chatId: chatId || p?.[phone]?.chatId || '' } }, result: null }));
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
      const ready = Object.keys(next).filter((k) => Number(next[k].due) <= now).map((k) => ({ phone: k, chatId: next[k].chatId || '', kind: next[k].kind || '' }));
      for (const { phone } of ready) delete next[phone];
      return { value: next, result: ready };
    });
    for (const { phone, chatId, kind } of due) {
      try {
        const mode = aiModeOf(await getSettings());
        if (kind === 'init' && mode !== AI_MODE.OFF) await runInit(phone, { chatId, notify: true });
        else if (mode === AI_MODE.DRAFT) await runDraft(phone, chatId);
        else if (mode === AI_MODE.SHADOW) await runShadow(phone, chatId);
        else log.step('到点不再调用 AI', { phone, result: AI_SKIP.MODE_OFF });
      } catch (err) {
        log.step('AI 判断出错', { phone, result: err.message, level: 'error' });
      }
    }
    await scheduleAlarm();
  });
}

async function runShadow(phone, chatId = '') {
  const settings = await getSettings();
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  const e = await eligibility(phone, record, settings);
  if (!e.ok) return log.step('到点不再调用 AI', { phone, result: e.reason });
  const stage = mapOldStage(record.合作阶段);
  let messages;
  try {
    messages = await readChat(phone, aiChatLimit(settings), chatId);
  } catch (err) {
    return log.step('影子模式读不到聊天记录，跳过', { phone, result: err.message, level: 'warn' });
  }
  const signals = (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[phone]?.signals || {};
  const res = await runOnce({ record, stage, messages, settings, signals });
  const entry = logEntry({ source: SOURCE.SHADOW, phone, record, stage, messages, res });
  await appendLog(entry);
  await saveLatest(phone, { at: entry.at, stage, wantedProduct: entry.wantedProduct, stageOut: entry.stageOut, action: entry.finalAction, aiAction: entry.action, reason: entry.reason, reply: entry.reply || entry.aiReply, ok: entry.ok, errors: entry.errors.slice(0, 3), ...(e.takeover ? { takeover: true } : {}) });
  log.step('影子模式 AI 判断', { phone, result: `${stage}：${res.final.action}${res.ok ? '' : `（校验没通过：${res.errors.length} 条）`}，只写 AI 日志，不发送` });
}

// ---------- 草稿确认（v0.17.0） ----------

export async function getDrafts() {
  const d = await get(KEYS.AI_DRAFTS, {});
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}
/** 改草稿：fn 直接改传进来的对象，返回值作为结果。 */
function patchDrafts(fn) {
  return update(KEYS.AI_DRAFTS, {}, (d) => {
    const cur = { ...(d && typeof d === 'object' ? d : {}) };
    const result = fn(cur);
    return { value: cur, result };
  });
}
function patchDraft(phone, id, patch) {
  return patchDrafts((all) => {
    if (!all[phone] || (id && all[phone].id !== id)) return false;
    all[phone] = { ...all[phone], ...patch };
    return true;
  });
}

const draftEvent = (phone, result) => (result ? logEvent({ type: EVENT.AI_DRAFT, phone, result }) : Promise.resolve(false));

/** 去掉这位达人的草稿（或「需要你处理」），回复草稿在 AI 日志里记下结果。返回去掉的草稿。 */
export async function dropDraft(phone, outcome, reason = '') {
  const d = await patchDrafts((all) => {
    const had = all[phone] || null;
    delete all[phone];
    return had;
  });
  if (!d) return null;
  if (d.kind === DRAFT_KIND.REPLY) await updateLog(d.logId, { outcome, outcomeReason: String(reason).slice(0, 200) });
  log.step(d.kind === DRAFT_KIND.REPLY ? 'AI 草稿作废' : '收起「需要你处理」', { phone, result: `${outcome}${reason ? `：${reason}` : ''}` });
  return d;
}

async function markStale(phone) {
  const changed = await patchDrafts((all) => {
    const d = all[phone];
    if (!d || d.status === DRAFT_STATUS.SENDING || d.status === DRAFT_STATUS.UNCONFIRMED) return false; // 发送中 / 可能已发出的不动
    all[phone] = { ...d, status: DRAFT_STATUS.STALE, staleAt: Date.now() };
    return true;
  });
  if (changed) log.step('对方又发来消息，草稿标为已过时', { phone, result: '2 分钟后重新生成' });
}

/** 素材编号 → 图片列表（草稿里按图片显示、可以去掉某张）。 */
function draftImages(assetIds, assets) {
  return (assetIds || []).flatMap((aid) => {
    const a = assets.find((x) => x.id === aid);
    return (a?.images || []).map((id) => ({ id, asset: aid, name: a.name || aid }));
  });
}

/** 新草稿（或「需要你处理」）放进去：替换旧的（旧回复草稿在日志里记「过时被替换 / 重新生成被替换」）。 */
async function putDraft(phone, draft, { regenerate = false } = {}) {
  const old = await patchDrafts((all) => {
    const prev = all[phone] || null;
    if (draft) all[phone] = draft;
    else delete all[phone];
    return prev;
  });
  if (old?.kind === DRAFT_KIND.REPLY) await updateLog(old.logId, { outcome: regenerate ? OUTCOME.REGENERATED : OUTCOME.REPLACED });
}

/**
 * 草稿确认模式到点（或「重新生成」）：调 AI → 按 action 生成草稿 / 需要你处理 / 只写日志。
 * regenerate：我点的「重新生成」——AI 请求失败时保留原来的草稿并报错。
 */
async function runDraft(phone, chatId = '', { regenerate = false } = {}) {
  const settings = await getSettings();
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  const mine = (await getDrafts())[phone];
  if (mine?.manual && !regenerate) {
    // 我让 AI 写的草稿还在（v0.18.1）：不自动生成新的去替换它（对方又发来消息时它已标为过时，可以「重新生成」）
    return log.step('有你让 AI 写的草稿，先不自动生成', { phone });
  }
  const e = await eligibility(phone, record, settings);
  if (!e.ok) {
    await dropDraft(phone, OUTCOME.INELIGIBLE, e.reason);
    if (regenerate) throw new Error(`AI 不处理：${e.reason}`);
    return log.step('到点不再调用 AI', { phone, result: e.reason });
  }
  const stage = mapOldStage(record.合作阶段);
  const old = (await getDrafts())[phone];
  chatId = chatId || old?.chatId || '';
  let messages;
  try {
    messages = await readChat(phone, aiChatLimit(settings), chatId);
  } catch (err) {
    if (regenerate) throw new Error(`读不到聊天记录：${err.message}`);
    log.step('读不到聊天记录，没有写草稿', { phone, result: err.message, level: 'warn' });
    const at = Date.now();
    await putDraft(phone, { id: `h_${at.toString(36)}`, phone, chatId, name: record.客户名 || phone, stage, logId: '', at, kind: DRAFT_KIND.HANDOFF, status: DRAFT_STATUS.READY, reply: '', images: [], reason: `读不到聊天记录，AI 没有写草稿：${err.message}`, suggestions: [] });
    await coop.notify(`draft:${phone}:${at}`, `${record.客户名 || phone} 需要你处理`, `读不到聊天记录，AI 没有写草稿：${err.message}`, { group: phone, important: true });
    return;
  }
  const signals = (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[phone]?.signals || {};
  const res = await runOnce({ record, stage, messages, settings, signals });
  const entry = logEntry({ source: SOURCE.DRAFT, phone, record, stage, messages, res });
  if (regenerate && res.failed) {
    await appendLog({ ...entry, outcome: '重新生成失败' });
    throw new Error(res.errors[0] || 'AI 请求失败');
  }
  const { draft, notify, outcome, event } = draftFromResult({ phone, chatId, record, stage, res, images: draftImages(res.final.images, res.assets), logId: entry.id, at: entry.at, takeover: Boolean(e.takeover) });
  if (notify && e.takeover) notify.title = `${notify.title}（你正在跟进）`;
  await appendLog({ ...entry, outcome });
  await putDraft(phone, draft, { regenerate });
  await saveLatest(phone, { at: entry.at, stage, wantedProduct: entry.wantedProduct, stageOut: entry.stageOut, action: entry.finalAction, aiAction: entry.action, reason: entry.reason, reply: entry.reply || entry.aiReply, ok: entry.ok, errors: entry.errors.slice(0, 3), draft: true });
  if (notify) await coop.notify(`draft:${phone}:${entry.at}`, notify.title, notify.message, { group: phone, important: true });
  await draftEvent(phone, event);
  log.step('AI 草稿', { phone, result: `${stage}：${res.final.action}${res.ok ? '' : `（校验没通过：${res.errors.length} 条）`}${draft?.kind === DRAFT_KIND.REPLY ? '，草稿等我确认' : ''}` });
  return draft;
}

/** 草稿还能不能留着（不在表、黑名单、人工跟进、阶段不由 AI 负责就作废）；「发送中」太久的改成「可能已发出」。 */
export async function sweepDrafts() {
  const drafts = await getDrafts();
  const phones = Object.keys(drafts);
  if (!phones.length) return 0;
  const records = await ds.listAll();
  const black = await blacklistSet();
  const settings = await getSettings();
  const pending = (await get(KEYS.AUTOREPLY_STATE, {}))?.pending || [];
  let dropped = 0;
  for (const phone of phones) {
    const d = drafts[phone];
    const record = records.find((r) => r.手机号 === phone) || null;
    const reason =
      d.status === DRAFT_STATUS.SENDING
        ? ''
        : draftInvalidReason({ inTable: Boolean(record), blacklisted: black.has(phone), takeover: record && !d.manual && !takeoverAllowed(settings) ? (await coop.takeoverStatus(phone, record)).active : false, stage: mapOldStage(record?.合作阶段 || ''), manual: Boolean(d.manual) });
    if (reason) {
      await dropDraft(phone, OUTCOME.INELIGIBLE, reason);
      dropped += 1;
    } else if (d.status === DRAFT_STATUS.SENDING && Date.now() - (d.sending?.at || 0) > SENDING_STUCK_MS && !pending.some((p) => p.draftId === d.id)) {
      await patchDraft(phone, d.id, { status: DRAFT_STATUS.UNCONFIRMED, error: '发送结果一直没有回报，可能已经发出：先在对话里核对' });
    }
  }
  return dropped;
}

/** 侧边栏：先复查，再按生成时间返回全部草稿和「需要你处理」。 */
export async function listDrafts() {
  await sweepDrafts();
  return Object.values(await getDrafts()).sort((a, b) => (a.at || 0) - (b.at || 0));
}

async function freshDraft(phone, id) {
  const d = (await getDrafts())[phone];
  if (!d || (id && d.id !== id)) throw new Error('这份草稿已经变了（可能被新消息替换或作废了），请看最新的');
  return d;
}

/**
 * 应用勾选的建议：想要的产品 / 收货时间写表，合作阶段经过 changeStage(by: ai)（不允许的直接拒绝，什么都不改），回访记进 coop_state.revisit。
 * 记一条「最近动作」（可撤销）。返回 { labels, notes }。
 */
async function applySuggestions(phone, d, chosen = []) {
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  if (!record) throw new Error('数据表里找不到这位达人了');
  const plan = planApply(record, d.suggestions, chosen);
  if (!plan.stage && !Object.keys(plan.fields).length && !plan.revisitDays) return { labels: [], notes: plan.notes };
  const reason = `AI 草稿：${d.reason || ''}`.slice(0, 200);
  let written = null;
  if (plan.stage) {
    // 收货时间用 AI 给的日期：先放进记录里，stageEffects 就不会再填「现在」
    const base = plan.fields.收货时间 ? { ...record, 收货时间: plan.fields.收货时间 } : record;
    try {
      written = await ds.changeStage(base, plan.stage, { by: BY.AI, reason, fields: plan.fields });
    } catch (err) {
      throw new Error(`合作阶段没改（其他建议也没应用）：${err.message}`);
    }
  } else if (Object.keys(plan.fields).length) {
    written = await ds.updateRecord(record.id, plan.fields, { by: BY.AI });
  }
  // 飞书表格没有「想要的产品」列（自动补列没成功，v0.18.2）：说明没写进去
  if (plan.fields[WANTED_COL] && (written?.skippedColumns || []).includes(WANTED_COL)) {
    plan.notes.push(`飞书表格没有「${WANTED_COL}」列，没写进去（自动补列没成功，原因见设置页「飞书电子表格」）`);
    plan.labels = plan.labels.filter((l) => !l.startsWith(WANTED_COL));
  }
  let revisitAt = 0;
  if (plan.revisitDays) {
    const entry = makeRevisit({ days: plan.revisitDays, stage: plan.stage || mapOldStage(record.合作阶段), name: record.客户名 || phone });
    revisitAt = entry.at;
    await patchCoopState((s) => ({ revisit: { ...(s.revisit || {}), [phone]: entry } }));
  }
  await addAction({ kind: 'ai', phone, name: record.客户名 || phone, label: `应用 AI 建议：${plan.labels.join('，')}`, prev: plan.prev, next: plan.next, ...(revisitAt ? { revisitAt } : {}) });
  log.step('应用 AI 建议', { phone, result: plan.labels.join('，') });
  return { labels: plan.labels, notes: plan.notes };
}

/**
 * 侧边栏「发送」：文字（编辑过就用编辑后的）+ 留下的图片，走 queueReply(manual) 立即发送；文字确认发出后才应用勾选的建议（draftSendResult）。
 * retry：发送失败后重试，或「确认没发出，重试」。
 */
export async function sendDraft({ phone, id, text, imageIds = [], chosen = [], retry = false }) {
  const d = await freshDraft(phone, id);
  if (d.kind !== DRAFT_KIND.REPLY) throw new Error('这一条没有回复草稿');
  if (d.status === DRAFT_STATUS.SENDING) throw new Error('正在发送');
  if (d.status === DRAFT_STATUS.STALE) throw new Error(d.manual ? '对方又发来了新消息，这份草稿已过时：点「重新生成」（用同一条指令）' : '对方又发来了新消息，这份草稿已过时：等新草稿（约 2 分钟），或点「重新生成」');
  if (d.status === DRAFT_STATUS.UNCONFIRMED && !retry) throw new Error('上次可能已经发出：先在对话里核对');
  const body = String(text ?? '').trim();
  if (!body) throw new Error('回复是空的');
  await sweepDrafts();
  const still = (await getDrafts())[phone];
  if (!still || still.id !== d.id) throw new Error('这位达人已经不符合 AI 处理条件，草稿已作废');
  if (chosen.includes('stage')) {
    const want = d.suggestions.find((s) => s.key === 'stage')?.value;
    const record = (await ds.listAll()).find((r) => r.手机号 === phone);
    const v = canChangeStage(mapOldStage(record?.合作阶段 || ''), want, BY.AI);
    if (want && !v.ok) throw new Error(`「合作阶段 → ${want}」不允许：${v.reason}。取消勾选这一项后再发送`);
  }
  const keep = (d.images || []).filter((i) => imageIds.includes(i.id)).map((i) => i.id);
  const edited = isEdited(d, body, keep);
  await patchDraft(phone, d.id, { status: DRAFT_STATUS.SENDING, error: '', sending: { text: body, imageIds: keep, chosen, edited, at: Date.now() } });
  const err = await queueReply({ phone, chatId: d.chatId, name: d.name, ruleId: '', ruleLabel: 'AI 草稿', text: body, images: keep, stage: d.stage, manual: true, via: 'ai-draft', draftId: d.id });
  if (err) {
    await patchDraft(phone, d.id, { status: DRAFT_STATUS.FAILED, error: err });
    throw new Error(err);
  }
  log.step('发送 AI 草稿', { phone, result: `${edited ? '编辑后' : '原样'}${keep.length ? `，${keep.length} 张图片` : ''}` });
  return { queued: true };
}

/**
 * autoreply.processDue 报告草稿的发送结果：
 * ok → 取消旧回访、应用勾选的建议、日志记「已发送」、去掉草稿；possiblySent → 「可能已发出」等我核对（不重发）；失败 → 标红、可以重试。
 */
export async function draftSendResult(item, { ok = false, possiblySent = false, error = '', imageNote = '' } = {}) {
  const d = (await getDrafts())[item.phone];
  if (!d || d.id !== item.draftId) return log.step('草稿发送结果对不上草稿', { phone: item.phone, result: ok ? '已发出' : error });
  if (!ok) {
    await patchDraft(item.phone, d.id, { status: possiblySent ? DRAFT_STATUS.UNCONFIRMED : DRAFT_STATUS.FAILED, error: possiblySent ? `${error || '页面没有回报'}（可能已经发出，不会自动重发：先在对话里核对）` : error || '发送失败' });
    return;
  }
  await finishSent(item.phone, d, imageNote);
}

async function finishSent(phone, d, imageNote = '') {
  const s = d.sending || {};
  await coop.cancelRevisit(phone, '给这位达人发出了新的草稿');
  let applyNote = '';
  let applied = [];
  try {
    const r = await applySuggestions(phone, d, s.chosen || []);
    applied = r.labels;
    applyNote = r.notes.join('；');
  } catch (err) {
    applyNote = err.message;
    log.step('草稿已发出，但建议没应用', { phone, result: err.message, level: 'warn' });
    await coop.notify(`draftapply:${phone}:${Date.now()}`, `${d.name} 的草稿已发出，但建议没应用`, err.message);
  }
  const { outcome, event } = outcomeOf('sent', { edited: Boolean(s.edited) });
  await updateLog(d.logId, { outcome, sentText: s.text || '', sentImages: s.imageIds || [], edited: Boolean(s.edited), applied, outcomeReason: [imageNote, applyNote].filter(Boolean).join('；').slice(0, 300) });
  await draftEvent(phone, event);
  await patchDrafts((all) => {
    if (all[phone]?.id === d.id) delete all[phone];
  });
}

/** 「确认已发出」（可能已发出的草稿）：按已发送处理，应用勾选的建议。 */
export async function confirmSent({ phone, id }) {
  const d = await freshDraft(phone, id);
  if (d.status !== DRAFT_STATUS.UNCONFIRMED) throw new Error('这份草稿不是「可能已发出」');
  await finishSent(phone, d, '我确认已发出');
  return {};
}

/** 「只应用建议，不回复」（回复草稿和「需要你处理」都可以）。 */
export async function applyDraft({ phone, id, chosen = [] }) {
  const d = await freshDraft(phone, id);
  if (d.status === DRAFT_STATUS.SENDING || d.status === DRAFT_STATUS.UNCONFIRMED) throw new Error('这份草稿正在发送或可能已经发出，先处理发送结果');
  if (!chosen.length) throw new Error('没有勾选建议');
  const r = await applySuggestions(phone, d, chosen);
  if (d.kind === DRAFT_KIND.REPLY) {
    const { outcome, event } = outcomeOf('applied');
    await updateLog(d.logId, { outcome, applied: r.labels, outcomeReason: r.notes.join('；') });
    await draftEvent(phone, event);
  }
  await patchDrafts((all) => {
    if (all[phone]?.id === d.id) delete all[phone];
  });
  return { applied: r.labels, notes: r.notes };
}

/** 「重新生成」：马上调用 AI（计入每日上限），新草稿替换旧的；失败时旧草稿保留。 */
export function regenerateDraft({ phone, id }) {
  return withLock('wa-outreach:ai-reply', async () => {
    const d = await freshDraft(phone, id);
    if (d.status === DRAFT_STATUS.SENDING || d.status === DRAFT_STATUS.UNCONFIRMED) throw new Error('这份草稿正在发送或可能已经发出');
    await update(KEYS.AI_PENDING, {}, (p) => {
      const next = { ...(p || {}) };
      delete next[phone];
      return { value: next, result: null };
    });
    if (d.manual) return { draft: (await instructionDraft(phone, d.instruction, d.chatId, { regenerate: true })) || null };
    const draft = await runDraft(phone, d.chatId, { regenerate: true });
    return { draft: draft || null };
  });
}

// ---------- 让 AI 写一条（v0.18.1） ----------

/**
 * 「对话」卡片的「让 AI 写一条」：带上我的临时指令（只用这一次）调 AI，结果放进「AI 草稿」等我确认（和普通草稿一样可以编辑、发送、作废）。
 * 不需要对方先发消息；人工跟进中、人工讲解、结束阶段、合作阶段为空都能用；AI 工作模式关闭也能用。计入每日上限。
 */
export function runInstruction({ phone, instruction, chatId = '' }) {
  return withLock('wa-outreach:ai-reply', async () => {
    const old = (await getDrafts())[phone];
    if (old && (old.status === DRAFT_STATUS.SENDING || old.status === DRAFT_STATUS.UNCONFIRMED)) throw new Error('这位达人有一份草稿正在发送或可能已经发出，先处理它');
    return { draft: (await instructionDraft(phone, instruction, chatId || old?.chatId || '')) || null };
  });
}

async function instructionDraft(phone, instruction, chatId = '', { regenerate = false } = {}) {
  const settings = await getSettings();
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  const text = String(instruction ?? '').trim();
  const e = instructionEligibility({
    aiEnabled: settings.aiEnabled,
    consent: Boolean(settings.aiDataConsentAt),
    inTable: Boolean(record),
    blacklisted: (await blacklistSet()).has(phone),
    blocked: Boolean((await getRunState()).blocked),
    instruction: text,
  });
  if (!e.ok) throw new Error(`不能让 AI 写：${e.reason}`);
  const stage = mapOldStage(record.合作阶段);
  let messages;
  try {
    messages = await readChat(phone, aiChatLimit(settings), chatId);
  } catch (err) {
    throw new Error(`读不到聊天记录：${err.message}`);
  }
  const signals = (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[phone]?.signals || {};
  const takeover = (await coop.takeoverStatus(phone, record)).active;
  const res = await runOnce({ record, stage, messages, settings, signals, instruction: text });
  const entry = logEntry({ source: SOURCE.INSTRUCTION, phone, record, stage, messages, res });
  if (res.failed) {
    await appendLog({ ...entry, outcome: regenerate ? '重新生成失败' : '请求失败' });
    throw new Error(res.errors[0] || 'AI 请求失败');
  }
  let { draft, outcome, event } = draftFromResult({ phone, chatId, record, stage, res, images: draftImages(res.final.images, res.assets), logId: entry.id, at: entry.at, takeover });
  if (!draft) {
    // AI 认为现在不用发（wait）：我主动要求的，放进「需要你处理」说明原因
    const reason = `AI 认为现在不该发：${String(res.out?.reason ?? '').trim() || '没有说明原因'}`;
    draft = { phone, chatId, name: record.客户名 || phone, stage, logId: entry.id, at: entry.at, rulesVersion: res.rulesVersion, id: `h_${entry.at.toString(36)}`, kind: DRAFT_KIND.HANDOFF, status: DRAFT_STATUS.READY, reply: '', images: [], reason, suggestions: [] };
    outcome = OUTCOME.HANDOFF;
    event = DRAFT_EVENT.HANDOFF;
  }
  draft = { ...draft, manual: true, instruction: text };
  await appendLog({ ...entry, outcome });
  await putDraft(phone, draft, { regenerate: true });
  await draftEvent(phone, event);
  log.step('让 AI 写一条', { phone, result: `${stage || '阶段空'}：${res.final.action}${res.ok ? '' : `（校验没通过：${res.errors.length} 条）`}${takeover ? '，人工跟进中' : ''}` });
  return draft;
}

/** 「不用了」：作废，原因写进 AI 日志。 */
export async function discardDraft({ phone, id, reason = '' }) {
  const d = await freshDraft(phone, id);
  if (d.status === DRAFT_STATUS.SENDING) throw new Error('正在发送，不能作废');
  const { outcome, event } = outcomeOf('discarded');
  await dropDraft(phone, outcome, reason);
  await draftEvent(phone, event);
  return {};
}

/** 关掉「需要你处理」。 */
export async function dismissHandoff({ phone, id }) {
  const d = await freshDraft(phone, id);
  if (d.kind !== DRAFT_KIND.HANDOFF) throw new Error('这一条是回复草稿，用「不用了」');
  await dropDraft(phone, OUTCOME.HANDOFF, '我关掉了');
  return {};
}

// ---------- 漏回的消息、让 AI 现在看一下（v0.18.0） ----------

/**
 * 可能漏回的消息：人工跟进结束、合作阶段改成 AI 负责的阶段、号码移出黑名单之后，
 * 如果聊天里最后一条是达人发的（我还没回），2 分钟后让 AI 看一下（和收到新消息一样排进合并等待）。不读聊天就不排。
 */
export async function checkMissed(phone, why = '') {
  try {
    const settings = await getSettings();
    if (aiModeOf(settings) === AI_MODE.OFF) return false;
    const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
    if (!record) return false;
    const empty = !mapOldStage(record.合作阶段);
    const ok = empty ? (await initCheck(phone, record, settings)).ok : (await eligibility(phone, record, settings)).ok;
    if (!ok) return false;
    let messages;
    try {
      messages = await readChat(phone, 5);
    } catch (err) {
      log.step('检查漏回的消息：读不到聊天记录', { phone, result: err.message });
      return false;
    }
    const last = [...messages].reverse().find((m) => m && (m.text || m.type));
    if (!last || last.fromMe) return false;
    const due = mergeDue(Date.now());
    await update(KEYS.AI_PENDING, {}, (p) => ({ value: { ...(p || {}), [phone]: { due, at: last.at || Date.now(), chatId: p?.[phone]?.chatId || '', ...(empty ? { kind: 'init' } : {}) } }, result: null }));
    await scheduleAlarm();
    log.step('最后一条是达人发的、还没回：2 分钟后让 AI 看一下', { phone, result: why });
    return true;
  } catch (err) {
    log.step('检查漏回的消息出错', { phone, result: err.message, level: 'warn' });
    return false;
  }
}

/** 「让 AI 现在看一下」：马上按当前工作模式调用一次（计入每日上限）；合作阶段为空的做 AI 补判。 */
export function aiNow(phone) {
  return withLock('wa-outreach:ai-reply', async () => {
    const settings = await getSettings();
    const mode = aiModeOf(settings);
    if (mode === AI_MODE.OFF) throw new Error('AI 工作模式是「关闭」');
    const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
    if (!record) throw new Error('数据表里没有这个号码');
    await update(KEYS.AI_PENDING, {}, (p) => {
      const next = { ...(p || {}) };
      delete next[phone];
      return { value: next, result: null };
    });
    if (!mapOldStage(record.合作阶段)) {
      const r = await runInit(phone, { manual: true });
      return { kind: 'init', ok: Boolean(r?.ok), reason: r?.reason || '' };
    }
    const e = await eligibility(phone, record, settings);
    if (!e.ok) throw new Error(`AI 不处理：${e.reason}`);
    if (mode === AI_MODE.DRAFT) {
      const draft = await runDraft(phone, '', { regenerate: true });
      return { kind: 'draft', draft: draft || null };
    }
    await runShadow(phone);
    return { kind: 'shadow' };
  });
}

// ---------- AI 补判（v0.18.0）：合作阶段为空的老联系人 ----------

export async function getInits() {
  const d = await get(KEYS.AI_INIT, {});
  return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

function patchInits(fn) {
  return update(KEYS.AI_INIT, {}, (d) => {
    const cur = { ...(d && typeof d === 'object' ? d : {}) };
    const result = fn(cur);
    return { value: cur, result };
  });
}

/**
 * 补判一个号码：先扫描聊天历史（规则，不用 AI）→ 读最近 60 条 → 调 AI（补判模式）→ 校验 → 结果放进 ai_init 等我确认。
 * 不写数据表。返回 { ok, reason, entry }。notify：单个号码时通知我（批量时由批量任务合并通知）。
 */
export async function runInit(phone, { chatId = '', notify = false, manual = false } = {}) {
  const settings = await getSettings();
  const record = (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  if (!record) return { ok: false, reason: '数据表里没有这个号码' };
  const ic = await initCheck(phone, record, settings);
  if (!ic.ok) {
    if (manual) throw new Error(`不能补判：${ic.reason}`);
    log.step('不做 AI 补判', { phone, result: ic.reason });
    return { ok: false, reason: ic.reason };
  }
  try {
    await scanPhone(phone, { force: true, record });
  } catch (err) {
    log.step('补判前扫描聊天历史失败', { phone, result: err.message, level: 'warn' });
  }
  const fresh = (await ds.listAll()).find((r) => r.手机号 === phone) || record;
  let messages;
  try {
    messages = await readChat(phone, AI_INIT_CHAT, chatId);
  } catch (err) {
    if (manual) throw new Error(`读不到聊天记录：${err.message}`);
    log.step('AI 补判读不到聊天记录', { phone, result: err.message, level: 'warn' });
    return { ok: false, reason: `读不到聊天记录：${err.message}` };
  }
  const signals = (await get(KEYS.AUTOREPLY_STATE, {}))?.contacts?.[phone]?.signals || {};
  const res = await runOnce({ record: fresh, stage: '', messages, settings, signals, init: true });
  const entry = logEntry({ source: SOURCE.INIT, phone, record: fresh, stage: '', messages, res });
  await appendLog({ ...entry, outcome: res.ok ? '等我确认' : '校验没通过' });
  if (res.failed) return { ok: false, reason: res.errors[0] || 'AI 请求失败' };
  const at = Date.now();
  const last = [...messages].reverse().find((m) => m && (m.text || m.type));
  const item = {
    id: `i_${at.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    phone,
    chatId,
    name: fresh.客户名 || phone,
    at,
    logId: entry.id,
    ok: res.ok,
    errors: res.errors.slice(0, 5),
    stage: res.final.stage,
    reviews: res.final.reviews || {},
    wantedProduct: res.final.wantedProduct || '',
    action: res.final.action,
    reply: res.final.action === 'reply' ? res.final.reply : '',
    images: res.final.action === 'reply' ? draftImages(res.final.images, res.assets) : [],
    reason: String(res.out?.reason ?? '').slice(0, 300),
    lastFromThem: Boolean(last && !last.fromMe),
  };
  await patchInits((all) => {
    all[phone] = item;
  });
  if (notify) await coop.notify(`init:${phone}`, `${item.name} 的阶段补判好了`, res.ok ? `AI 判断：${item.stage}。在侧边栏「待办」→「阶段补判」里确认。` : '校验没通过，在侧边栏「待办」→「阶段补判」里看。', { group: phone, important: true });
  log.step('AI 补判', { phone, result: res.ok ? `${item.stage}，等我确认` : `校验没通过：${res.errors.length} 条` });
  return { ok: res.ok, reason: res.ok ? '' : res.errors[0], entry: item };
}

/** 侧边栏：补判结果（已经不是空阶段的、不在表里的去掉）。 */
export async function listInits() {
  const all = await getInits();
  const phones = Object.keys(all);
  if (!phones.length) return [];
  const records = await ds.listAll();
  const gone = phones.filter((p) => {
    const r = records.find((x) => x.手机号 === p);
    return !r || mapOldStage(r.合作阶段);
  });
  if (gone.length) await patchInits((cur) => gone.forEach((p) => delete cur[p]));
  return Object.values(all).filter((x) => !gone.includes(x.phone)).sort((a, b) => (a.at || 0) - (b.at || 0));
}

/**
 * 确认补判：合作阶段经过 changeStage(by: ai-init)（只能从空阶段出发），勾选的审核列（只写待审核）和想要的产品一起写；
 * send：同时发送回复（编辑过的文字 + 留下的图片，走 queueReply(manual)）。记一条「最近动作」（可撤销）。
 * chosen：['stage', 'reviews', 'wantedProduct']，stage 必须勾。
 */
export async function confirmInit({ phone, id, chosen = [], send = false, text = '', imageIds = [] }) {
  const item = (await getInits())[phone];
  if (!item || (id && item.id !== id)) throw new Error('这条补判已经变了，请刷新');
  if (!item.ok) throw new Error('这条补判校验没通过，只能忽略');
  if (!chosen.includes('stage')) throw new Error('要先勾选合作阶段');
  const record = (await ds.listAll()).find((r) => r.手机号 === phone);
  if (!record) throw new Error('数据表里找不到这位达人了');
  const fields = {};
  if (chosen.includes('reviews')) for (const [col, v] of Object.entries(item.reviews || {})) if (REVIEW_COLUMNS.includes(col) && v === REVIEW.PENDING) fields[col] = REVIEW.PENDING;
  if (chosen.includes('wantedProduct') && item.wantedProduct && item.wantedProduct !== String(record[WANTED_COL] ?? '').trim()) fields[WANTED_COL] = item.wantedProduct;
  const body = String(text ?? '').trim();
  if (send && !body) throw new Error('回复是空的');
  await ds.changeStage(record, item.stage, { by: BY.AI_INIT, reason: `AI 补判：${item.reason}`.slice(0, 200), fields });
  const prev = { 合作阶段: '', ...Object.fromEntries(Object.keys(fields).map((k) => [k, String(record[k] ?? '')])) };
  const next = { 合作阶段: item.stage, ...fields };
  const labels = [`合作阶段 → ${item.stage}`, ...Object.entries(fields).map(([k, v]) => `${k} → ${v}`)];
  await addAction({ kind: 'ai', phone, name: record.客户名 || phone, label: `确认 AI 补判：${labels.join('，')}`, prev, next });
  await patchInits((all) => {
    if (all[phone]?.id === item.id) delete all[phone];
  });
  await updateLog(item.logId, { outcome: send ? '确认补判并发送' : '确认补判', applied: labels });
  log.step('确认 AI 补判', { phone, result: labels.join('，') });
  let sendError = '';
  if (send) {
    const keep = (item.images || []).filter((i) => imageIds.includes(i.id)).map((i) => i.id);
    sendError = (await queueReply({ phone, chatId: item.chatId, name: item.name, ruleId: '', ruleLabel: 'AI 补判', text: body, images: keep, stage: item.stage, manual: true, via: 'ai-init' })) || '';
    if (sendError) log.step('补判的回复没能发送', { phone, result: sendError, level: 'warn' });
  }
  return { labels, sendError };
}

/** 忽略补判：去掉这条结果，以后收到消息不再自动补判（批量补判照样包括）。 */
export async function ignoreInit({ phone, id }) {
  const item = await patchInits((all) => {
    const had = all[phone];
    if (!had || (id && had.id !== id)) return null;
    delete all[phone];
    return had;
  });
  if (!item) throw new Error('这条补判已经变了，请刷新');
  await update(KEYS.AI_INIT_IGNORED, {}, (m) => ({ value: { ...(m || {}), [phone]: Date.now() } }));
  await updateLog(item.logId, { outcome: '忽略补判' });
  log.step('忽略 AI 补判', { phone });
  return {};
}

/** 批量补判前：符合补判条件的号码（不包括已经有补判结果的）。 */
export async function initCandidates() {
  const settings = await getSettings();
  const records = await ds.listAll();
  const inits = await getInits();
  const out = [];
  for (const r of records) {
    if (!r.手机号 || inits[r.手机号]) continue;
    if ((await initCheck(r.手机号, r, settings)).ok) out.push(r.手机号);
  }
  return [...new Set(out)];
}

// ---------- 测试用例 ----------

export async function getTests() {
  const list = await get(KEYS.AI_TESTS, []);
  return Array.isArray(list) ? list.map(withoutIntent) : [];
}

/** v0.18.2 删掉了意向：旧用例里的 intent / expectIntent 读取时去掉（migrateV0182 也会写回）。 */
export function withoutIntent(t) {
  const { intent, expectIntent, ...rest } = t || {};
  return rest;
}
export function saveTest(t) {
  const item = {
    id: String(t?.id || `t_${Date.now().toString(36)}`),
    name: String(t?.name ?? '').trim().slice(0, 60) || '未命名用例',
    stage: String(t?.stage ?? ''),
    brand: String(t?.brand ?? ''),
    conversation: String(t?.conversation ?? '').slice(0, 10000),
    expectAction: String(t?.expectAction ?? ''),
  };
  return update(KEYS.AI_TESTS, [], (list) => {
    const arr = Array.isArray(list) ? list.filter((x) => x.id !== item.id) : [];
    return { value: [...arr, item].slice(-200), result: item };
  });
}
export function deleteTest(id) {
  return update(KEYS.AI_TESTS, [], (list) => ({ value: (Array.isArray(list) ? list : []).filter((x) => x.id !== id), result: {} }));
}
