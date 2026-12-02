// 发送队列状态机。
//
// 记录状态：未建联 → 发送中 → 已建联·等待回复 / 号码未注册 / 发送失败（另有 跳过；客户回复后由 autoreply 改为 主动联系·等待Amazon主页）。
// 表格里的自定义状态（手动判断的进度）不会被处理，也不会被改动。
// 发送模式（设置 sendMode）：
//   manual 人工确认：填好内容后等用户按回车；
//   batch  批次半自动：自动点击发送，每发完一批暂停，等用户点「继续」；
//   auto   全自动：自动点击发送，每批之间自动休息。
//
// 运行阶段 phase：idle 空闲 / running 正在处理一条 / waiting 等待下一条（闹钟） / paused 暂停等「继续」。
// 当前任务 stage：
//   checking     断点续发：打开对话（不预填）核对聊天记录里是否已有这条消息
//   opening      打开对话并填好内容（此时一定还没发出）
//   waiting_send 人工模式，等用户按回车
//   sending      自动模式，已决定点击发送，正在确认（可能已经发出）
//
// 绝不重复发送：任何「可能已经发出」的情况（页面在 waiting_send / sending 时刷新、点击后没确认到、
// 浏览器重启时记录仍是「发送中」）都先进入 checking 核对，聊天记录里已有就标「已建联」，没有才重新发送。
//
// 所有状态都在 chrome.storage.local 的 run_state 键；每一步先写状态再动作。
// 所有操作用同一把队列锁串行执行；页面回报都带 recordId，与当前任务不符的直接忽略。
import * as ds from '../datasource/index.js';
import { STATUS, isContacted } from '../datasource/index.js';
import { KEYS, get, update, withLock, getSettings, saveSettings } from '../shared/storage.js';
import { chooseOpening, allOpenings } from '../shared/template.js';
import { normalizePhone } from '../shared/phone.js';
import { buildSendUrl, REASON, DRIVER, withTimeout } from '../content/drivers/common.js';
import * as scheduler from './scheduler.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('队列');

export const PHASE = Object.freeze({ IDLE: 'idle', RUNNING: 'running', WAITING: 'waiting', PAUSED: 'paused' });
export const STAGE = Object.freeze({ CHECKING: 'checking', OPENING: 'opening', WAITING_SEND: 'waiting_send', SENDING: 'sending' });
export const SEND_MODE = Object.freeze({ MANUAL: 'manual', BATCH: 'batch', AUTO: 'auto' });

const WA_URL_PATTERN = 'https://web.whatsapp.com/*';
const QUEUE_LOCK = 'wa-outreach:queue';
const MAX_OPEN_ATTEMPTS = 3; // 同一条因页面刷新而重新打开的次数上限
const NAV_GRACE_MS = 60_000; // 跳转后这么久之内加载的页面视为刚跳转过来的
const MAX_RETRIES = 1; // 可恢复的失败自动重试次数
const MAX_CONSECUTIVE_FAILURES = 3; // 连续失败这么多次自动暂停
const RECENT_LIMIT = 10;
const DELAY = Object.freeze({ failed: 5000, retry: 10_000, short: 1500 });
const WATCHDOG = Object.freeze({ open: 150_000, sending: 120_000 });
// 可恢复（发送前就失败，一定没发出）的失败原因：自动重试 1 次。「号码未注册」等不重试。
// 按前缀匹配（wa-js 的原因后面会附带细节）。
const RETRYABLE = [REASON.TIMEOUT, REASON.FILL_FAILED, REASON.NO_SEND_BUTTON, REASON.DRIVER_NOT_READY, REASON.CHECK_FAILED];
const isRetryable = (reason) => RETRYABLE.some((r) => String(reason).startsWith(r));
// wa-js 连续出错这么多次自动切回 DOM 驱动
const MAX_DRIVER_ERRORS = 3;
// 封禁类连接状态（WPP.on('conn.stream_mode_changed')），出现时立即停止一切发送
export const BLOCK_MODES = Object.freeze(['TOS_BLOCK', 'SMB_TOS_BLOCK']);

const DEFAULT_RUN_STATE = Object.freeze({
  phase: PHASE.IDLE,
  current: null,
  nextAt: 0,
  waitReason: '', // interval / batchRest / window / retry / short
  pauseReason: '', // batch / failures
  retry: null, // { recordId, retries, text, stage }
  pendingChecks: {}, // recordId → 当时选中的开场白（下次核对用）
  lastTabId: null,
  message: '',
  today: { date: '', count: 0 },
  session: { count: 0, startedAt: 0 },
  batchCount: 0,
  consecutiveFailures: 0,
  recent: [],
  blocked: null, // { mode, at }：账号被封禁 / 限制，解除前不能开始
  wajsErrors: 0, // wa-js 驱动连续出错次数
  driverNotice: '', // 驱动自动切换等提示
});

const serial = (fn) => withLock(QUEUE_LOCK, fn);

/** 在队列锁内执行 fn（自动回复用 DOM 驱动发送时，避免和发送队列同时操作页面）。 */
export const runExclusive = serial;

// ---------- 小工具 ----------

function pad(n) {
  return String(n).padStart(2, '0');
}
function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function formatDateTime(d = new Date()) {
  return `${todayKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function label(task) {
  return task.name ? `${task.name}（${task.phone}）` : task.phone;
}
function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function normalizeState(raw) {
  const state = { ...DEFAULT_RUN_STATE, ...(raw || {}) };
  if (!Object.values(PHASE).includes(state.phase)) state.phase = PHASE.IDLE;
  if (state.today?.date !== todayKey()) state.today = { date: todayKey(), count: 0 }; // 第二天自动重置
  state.pendingChecks = state.pendingChecks || {};
  state.recent = state.recent || [];
  state.session = state.session || { count: 0, startedAt: 0 };
  return state;
}

export async function getRunState() {
  return normalizeState(await get(KEYS.RUN_STATE, null));
}

/** 修改运行状态。patch 可以是对象，也可以是 (state) => 对象。 */
function patchRunState(patch) {
  return update(KEYS.RUN_STATE, null, (raw) => {
    const state = normalizeState(raw);
    const value = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
    return { value, result: value };
  });
}

function withRecent(list, who, result, reason = '') {
  const entry = { at: formatDateTime(), phone: who.phone ?? who.手机号, name: who.name ?? who.客户名 ?? '', result, reason };
  return [entry, ...list].slice(0, RECENT_LIMIT);
}

function withoutKey(obj, key) {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

async function safeUpdateRecord(id, fields) {
  try {
    await ds.updateRecord(id, fields);
  } catch (err) {
    log.warn('更新记录失败（可能已被删除）：', id, err.message);
  }
}

async function findRecord(id) {
  return (await ds.listAll()).find((r) => r.id === id) || null;
}

async function notifyCancel(tabId) {
  if (!tabId) return;
  try {
    await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'wa:cancel' }), 10_000);
  } catch {
    // 页面可能已关闭或正在加载，忽略。
  }
}

function isSendUrlFor(url, phone) {
  try {
    const u = new URL(url);
    return u.pathname.startsWith('/send') && u.searchParams.get('phone') === phone;
  } catch {
    return false;
  }
}

// ---------- 打开对话 ----------

/**
 * 在 WhatsApp 标签页里开始任务：
 * - wa-js：不刷新页面，直接让内容脚本执行（wa:run）；内容脚本不在时打开 WhatsApp 首页，加载后由 content:ready 接手；
 * - DOM：优先让内容脚本跳转到 /send 链接，失败时直接改标签页地址；没有标签页就新建。
 */
async function openInWhatsAppTab(task, preferredTabId) {
  if (task.driver === DRIVER.WAJS) return runInWhatsAppTab(task, preferredTabId);
  const text = task.stage === STAGE.CHECKING ? '' : task.text;
  const url = buildSendUrl(task.phone, text);
  const tabs = await chrome.tabs.query({ url: WA_URL_PATTERN });
  let tab = tabs.find((t) => t.id === preferredTabId) || tabs[0];
  if (!tab) {
    tab = await chrome.tabs.create({ url, active: true });
    return tab.id;
  }
  let handled = false;
  try {
    const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:open', phone: task.phone, text }), 10_000);
    handled = Boolean(res?.ok);
  } catch {
    handled = false; // 内容脚本还没注入（例如扩展刚重新加载）
  }
  if (!handled) await chrome.tabs.update(tab.id, { url });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return tab.id;
}

async function runInWhatsAppTab(task, preferredTabId) {
  const home = 'https://web.whatsapp.com/';
  const tabs = await chrome.tabs.query({ url: WA_URL_PATTERN });
  let tab = tabs.find((t) => t.id === preferredTabId) || tabs[0];
  if (!tab) {
    tab = await chrome.tabs.create({ url: home, active: true });
    return tab.id;
  }
  let handled = false;
  try {
    const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:run', task: { ...task, tabId: tab.id } }), 10_000);
    handled = Boolean(res?.ok);
  } catch {
    handled = false;
  }
  if (!handled) await chrome.tabs.update(tab.id, { url: home });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return tab.id;
}

function makeTask(record, stage, { text = '', checkTexts = [], retries = 0 } = {}) {
  return {
    driver: DRIVER.DOM, // beginTask 时按设置填写
    recordId: record.id,
    phone: record.手机号,
    name: record.客户名,
    text,
    checkTexts,
    stage,
    retries,
    attempts: 1,
    navigatedAt: 0,
    stageSince: 0,
    tabId: null,
  };
}

/** 先把任务写入 storage，再跳转页面（DOM）或通知页面执行（wa-js）；页面加载后由 content.js 接着执行。 */
async function beginTask(task) {
  const now = Date.now();
  const { sendDriver } = await getSettings();
  const t = { ...task, driver: sendDriver === DRIVER.WAJS ? DRIVER.WAJS : DRIVER.DOM, navigatedAt: now, stageSince: now };
  log.step(t.stage === STAGE.CHECKING ? '核对是否已发过' : '打开对话', {
    phone: t.phone,
    result: `驱动 ${t.driver}，号码共 ${String(t.phone).length} 位（前 ${String(t.phone).slice(0, 2)}）${t.attempts > 1 ? `，第 ${t.attempts} 次打开` : ''}${t.retries ? `，重试 ${t.retries}` : ''}`,
  });
  const state = await patchRunState({
    phase: PHASE.RUNNING,
    current: t,
    nextAt: 0,
    waitReason: '',
    message: t.stage === STAGE.CHECKING ? `正在核对 ${label(t)} 是否已经发过……` : `正在打开 ${label(t)} 的对话……`,
  });
  await scheduler.setWatchdog(WATCHDOG.open);
  try {
    const tabId = await openInWhatsAppTab(t, state.lastTabId);
    await patchRunState((s) => ({
      lastTabId: tabId,
      current: s.current?.recordId === t.recordId ? { ...s.current, tabId } : s.current,
    }));
  } catch (err) {
    log.error('打开 WhatsApp 失败', err, `号码 ${t.phone}`);
    await stopInner(`打开 WhatsApp 失败：${err.message}`);
  }
}

/** 可能已经发出：改为核对阶段，重新打开对话（不预填）看聊天记录。 */
async function toChecking(task, message) {
  const t = { ...task, stage: STAGE.CHECKING, checkTexts: unique([task.text, ...(task.checkTexts || [])]), attempts: 1 };
  if (task.text) await patchRunState((s) => ({ pendingChecks: { ...s.pendingChecks, [task.recordId]: task.text } }));
  await beginTask(t);
  if (message) await patchRunState({ message });
}

// ---------- 调度 ----------

const WAIT_LABEL = { interval: '间隔等待', batchRest: '批间休息', window: '等待发送时间段', retry: '稍后重试', short: '短暂等待' };

async function waitUntil(at, reason, message) {
  log.step(WAIT_LABEL[reason] || '等待', { result: `约 ${Math.max(0, Math.round((at - Date.now()) / 1000))} 秒后继续` });
  await patchRunState({ phase: PHASE.WAITING, nextAt: at, waitReason: reason, ...(message ? { message } : {}) });
  await scheduler.scheduleNext(at, () => tick().catch((err) => log.error(err)));
}

async function pauseInner(reason, message) {
  log.step('自动暂停', { level: 'warn', result: message });
  await scheduler.cancelNext();
  await scheduler.clearWatchdog();
  await patchRunState({ phase: PHASE.PAUSED, pauseReason: reason, nextAt: 0, waitReason: '', message });
}

/**
 * 停止：当前这条如果还没填好（opening）改回「未建联」；如果可能已经发出（waiting_send / sending）
 * 或正在核对（checking），保持「发送中」，下次开始时先核对，绝不直接重发。
 */
async function stopInner(message) {
  log.step('停止发送', { result: message });
  const state = await getRunState();
  const task = state.current;
  await scheduler.cancelNext();
  await scheduler.clearWatchdog();
  let pendingChecks = state.pendingChecks;
  let extra = '';
  if (task) {
    if (task.stage === STAGE.OPENING) {
      await safeUpdateRecord(task.recordId, { 状态: STATUS.PENDING });
      pendingChecks = withoutKey(pendingChecks, task.recordId);
    } else {
      if (task.text) pendingChecks = { ...pendingChecks, [task.recordId]: task.text };
      extra = `\n${label(task)} 保持「发送中」，下次开始时会先核对是否已发出，不会重复发送。`;
    }
    await notifyCancel(task.tabId);
  }
  if (state.retry) await safeUpdateRecord(state.retry.recordId, { 状态: STATUS.PENDING });
  await patchRunState({ phase: PHASE.IDLE, current: null, nextAt: 0, waitReason: '', pauseReason: '', retry: null, pendingChecks, message: message + extra });
}

/** 一条结束后安排下一条：安全阀、批次、间隔。 */
async function scheduleAfter(kind) {
  const state = await getRunState();
  if (state.phase !== PHASE.RUNNING) return;
  const settings = await getSettings();

  if (state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    await pauseInner('failures', `连续失败 ${state.consecutiveFailures} 次，已自动暂停。请检查 WhatsApp 页面和网络后点「继续」。`);
    return;
  }
  if (kind === 'sent') {
    if (state.today.count >= settings.dailyLimit || state.session.count >= settings.sessionLimit) {
      await advance(); // 由 advance 给出上限提示并停止
      return;
    }
    if (settings.sendMode !== SEND_MODE.MANUAL && state.batchCount >= settings.batchSize) {
      if (settings.sendMode === SEND_MODE.BATCH) {
        await pauseInner('batch', `本批 ${state.batchCount} 条已发完。检查无误后点「继续」发送下一批。`);
        return;
      }
      const rest = scheduler.randomBatchRest(settings);
      await patchRunState({ batchCount: 0 });
      await waitUntil(Date.now() + rest, 'batchRest', `本批 ${state.batchCount} 条已发完，休息约 ${Math.round(rest / 60000)} 分钟后自动继续。`);
      return;
    }
    await waitUntil(Date.now() + scheduler.randomInterval(settings), 'interval');
    return;
  }
  const delay = kind === 'retry' ? DELAY.retry : kind === 'failed' ? DELAY.failed : DELAY.short;
  await waitUntil(Date.now() + delay, kind === 'retry' ? 'retry' : 'short');
}

/** 选出下一条：重试 → 中断的「发送中」（先核对）→ 未建联（同号码已建联过的标为跳过）。 */
async function pickNext(state) {
  const records = await ds.listAll();
  if (state.retry) {
    const r = records.find((x) => x.id === state.retry.recordId);
    if (r && (r.状态 === STATUS.SENDING || r.状态 === STATUS.PENDING)) {
      return { record: r, kind: state.retry.stage === STAGE.CHECKING ? 'check' : 'retry', retry: state.retry, skipped: [] };
    }
  }
  const unsure = records.find((r) => r.状态 === STATUS.SENDING);
  if (unsure) return { record: unsure, kind: 'check', skipped: [] };

  const sentPhones = new Set(records.filter((r) => isContacted(r.状态)).map((r) => r.手机号));
  const skipped = [];
  for (const r of records) {
    if (r.状态 !== STATUS.PENDING) continue;
    if (r.手机号 && sentPhones.has(r.手机号)) {
      await safeUpdateRecord(r.id, { 状态: STATUS.SKIPPED, 失败原因: '该号码已经建联过（表格里有同号码的其他记录），自动跳过' });
      skipped.push(r);
      continue;
    }
    return { record: r, kind: 'new', skipped };
  }
  return { record: null, skipped };
}

/** 处理下一条。调用方必须持有队列锁。 */
async function advance() {
  const state = await getRunState();
  if (state.phase !== PHASE.RUNNING && state.phase !== PHASE.WAITING) return;
  if (state.current) return;
  const settings = await getSettings();

  if (state.today.count >= settings.dailyLimit) {
    await stopInner(`今日已发 ${state.today.count} 条，达到每日上限 ${settings.dailyLimit} 条，已停止。明天会自动重置计数。`);
    return;
  }
  if (state.session.count >= settings.sessionLimit) {
    await stopInner(`本次会话已发 ${state.session.count} 条，达到单次会话上限 ${settings.sessionLimit} 条，已停止。`);
    return;
  }
  const win = scheduler.checkWindow(settings);
  if (!win.inside) {
    await waitUntil(
      win.nextStart.getTime(),
      'window',
      `现在不在允许发送的时间段（${settings.windowStart}–${settings.windowEnd}），将在 ${formatDateTime(win.nextStart)} 自动继续。`,
    );
    return;
  }

  const next = await pickNext(state);
  if (next.skipped.length) {
    await patchRunState((s) => ({
      recent: next.skipped.reduce((list, r) => withRecent(list, r, '跳过', '号码已建联过'), s.recent),
    }));
  }
  const record = next.record;
  if (!record) {
    await stopInner('没有「未建联」的记录了，已全部处理完。');
    return;
  }

  if (next.kind === 'check') {
    const remembered = state.pendingChecks[record.id] || next.retry?.text || '';
    const checkTexts = unique([remembered, record.已发内容, ...allOpenings(record, settings)]);
    await patchRunState({ retry: null });
    await beginTask(makeTask(record, STAGE.CHECKING, { text: remembered, checkTexts, retries: next.retry?.retries ?? 0 }));
    return;
  }

  // 发送前再校验一次号码（飞书表格里可能有格式不对的号码），不合格的直接标「发送失败」，不去打开对话
  const checked = normalizePhone(record.手机号, { defaultCountryCode: settings.defaultCountryCode });
  if (!checked.valid) {
    log.step('号码格式不对，跳过发送', { phone: record.手机号, level: 'warn', result: checked.reason });
    await safeUpdateRecord(record.id, { 状态: STATUS.FAILED, 失败原因: `号码格式不对：${checked.reason}` });
    await patchRunState((s) => ({ recent: withRecent(s.recent, record, '失败', `号码格式不对：${checked.reason}`) }));
    await waitUntil(Date.now() + DELAY.short, 'short');
    return;
  }
  record.手机号 = checked.phone;

  const text = next.kind === 'retry' && next.retry.text ? next.retry.text : chooseOpening(record, settings);
  if (!text) {
    await stopInner('没有可用的开场白：请在设置里填写开场白模板，或在数据表的「话术模板」列填写。');
    return;
  }
  if (record.状态 !== STATUS.SENDING) await ds.updateRecord(record.id, { 状态: STATUS.SENDING });
  await patchRunState({ retry: null });
  await beginTask(makeTask(record, STAGE.OPENING, { text, retries: next.retry?.retries ?? 0 }));
}

// ---------- 结果处理 ----------

async function markSent(task, text, how) {
  log.step(how === 'checked' ? '核对确认已发送' : '已发送', { phone: task.phone, result: `驱动 ${task.driver || 'dom'}` });
  await scheduler.clearWatchdog();
  const sentText = text || task.text;
  await safeUpdateRecord(task.recordId, { 状态: STATUS.SENT, 发送时间: formatDateTime(), 已发内容: sentText, 失败原因: '' });
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    today: { date: todayKey(), count: s.today.count + 1 },
    session: { ...s.session, count: s.session.count + 1 },
    batchCount: s.batchCount + 1,
    consecutiveFailures: 0,
    recent: withRecent(s.recent, task, how === 'checked' ? '已发送（核对确认）' : '已发送'),
    message:
      how === 'checked'
        ? `${label(task)}：聊天记录里已有这条消息，已标记为已发送（没有重复发送）。`
        : `已发送给 ${label(task)}。`,
  }));
}

async function markFailed(task, reason) {
  log.step('发送失败', { phone: task.phone, level: 'warn', result: reason });
  await scheduler.clearWatchdog();
  const status = reason === REASON.NOT_REGISTERED ? STATUS.NOT_REGISTERED : STATUS.FAILED;
  await safeUpdateRecord(task.recordId, { 状态: status, 失败原因: reason });
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    consecutiveFailures: s.consecutiveFailures + 1,
    recent: withRecent(s.recent, task, '失败', reason),
    message: `${label(task)}：${reason}（已标记为失败）`,
  }));
}

/**
 * 失败处理：
 * - 可能已经发出 → 先核对（最多 1 次），仍无法确认则标失败并提示人工核对；
 * - 可恢复的失败（页面超时等，一定没发出）→ 自动重试 1 次；
 * - 其他（号码未注册等）→ 直接标失败。
 */
async function handleFailure(task, reason, { possiblySent = false } = {}) {
  log.step('出现问题', { phone: task.phone, level: 'warn', result: `${reason}${possiblySent ? '（可能已发出，先核对）' : ''}` });
  await scheduler.clearWatchdog();
  if (possiblySent) {
    if (task.retries >= MAX_RETRIES) {
      await markFailed(task, `${reason}（可能已经发出，请在 WhatsApp 里人工核对，不要直接改回未建联）`);
      await scheduleAfter('failed');
      return;
    }
    await toChecking({ ...task, retries: task.retries + 1 }, `${label(task)}：${reason}，正在核对是否已经发出……`);
    return;
  }
  if (isRetryable(reason) && task.retries < MAX_RETRIES) {
    await patchRunState((s) => ({
      current: null,
      retry: { recordId: task.recordId, retries: task.retries + 1, text: task.text, stage: task.stage },
      recent: withRecent(s.recent, task, '重试', reason),
      message: `${label(task)}：${reason}，稍后自动重试 1 次。`,
    }));
    await scheduleAfter('retry');
    return;
  }
  await markFailed(task, reason);
  await scheduleAfter('failed');
}

function currentFor(state, recordId, stages) {
  const t = state.current;
  if (!t || t.recordId !== recordId) return null;
  if (stages && !stages.includes(t.stage)) return null;
  return t;
}

/** 驱动自动切回 DOM（wa-js 初始化失败或连续出错）。 */
async function fallbackToDom(why) {
  const settings = await getSettings();
  if (settings.sendDriver !== DRIVER.WAJS) return;
  await saveSettings({ sendDriver: DRIVER.DOM });
  await patchRunState({ wajsErrors: 0, driverNotice: `wa-js 驱动${why}，已自动切回 DOM 驱动。可在设置里再切换回来。` });
  log.step('自动切回 DOM 驱动', { level: 'warn', result: why });
}

/** 记录 wa-js 驱动的成败：初始化失败或连续出错 3 次时切回 DOM。 */
async function noteDriver(task, msg) {
  if (task.driver !== DRIVER.WAJS) return;
  if (msg.driverInitFailed) {
    await fallbackToDom(`初始化失败（${msg.reason}）`);
    return;
  }
  if (msg.driverError) {
    const state = await patchRunState((s) => ({ wajsErrors: s.wajsErrors + 1 }));
    if (state.wajsErrors >= MAX_DRIVER_ERRORS) await fallbackToDom(`连续出错 ${state.wajsErrors} 次`);
  } else if (msg.type === 'content:sent' || (msg.type === 'content:checked' && msg.ok)) {
    await patchRunState({ wajsErrors: 0 });
  }
}

function blockedMessage(blocked) {
  return `账号状态异常（${blocked.mode}），可能已被 WhatsApp 封禁或限制。已停止所有发送。请先在手机上确认账号状态，确认恢复正常后再点「解除提示」。`;
}

// ---------- 对外操作（侧边栏） ----------

export function start() {
  return serial(async () => {
    log.step('点击开始');
    const state = await getRunState();
    if (state.phase !== PHASE.IDLE) return state;
    if (state.blocked) {
      await patchRunState({ message: blockedMessage(state.blocked) });
      return getRunState();
    }
    await patchRunState({
      driverNotice: '',
      phase: PHASE.RUNNING,
      session: { count: 0, startedAt: Date.now() },
      batchCount: 0,
      consecutiveFailures: 0,
      pauseReason: '',
      message: '已开始。',
    });
    await advance();
    return getRunState();
  });
}

/** 暂停后继续（批次发完、连续失败）。 */
export function resume() {
  return serial(async () => {
    log.step('点击继续');
    const state = await getRunState();
    if (state.phase !== PHASE.PAUSED) return state;
    if (state.blocked) {
      await patchRunState({ message: blockedMessage(state.blocked) });
      return getRunState();
    }
    await patchRunState({
      phase: PHASE.RUNNING,
      batchCount: state.pauseReason === 'batch' ? 0 : state.batchCount,
      consecutiveFailures: state.pauseReason === 'failures' ? 0 : state.consecutiveFailures,
      pauseReason: '',
      message: '已继续。',
    });
    await advance();
    return getRunState();
  });
}

export function stop() {
  return serial(async () => {
    await stopInner('已停止。');
    return getRunState();
  });
}

export function skip() {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (!task) return state;
    log.step('手动跳过', { phone: task.phone });
    if (task.stage === STAGE.SENDING) {
      await patchRunState({ message: '正在确认自动发送的结果，暂时不能跳过。' });
      return getRunState();
    }
    await scheduler.clearWatchdog();
    await notifyCancel(task.tabId);
    await safeUpdateRecord(task.recordId, { 状态: STATUS.SKIPPED });
    await patchRunState((s) => ({
      current: null,
      pendingChecks: withoutKey(s.pendingChecks, task.recordId),
      recent: withRecent(s.recent, task, '跳过', '手动跳过'),
      message: `已跳过 ${label(task)}。`,
    }));
    await scheduleAfter('skipped');
    return getRunState();
  });
}

/** 闹钟到点：继续下一条（可重复调用）。 */
export function tick() {
  return serial(async () => {
    const state = await getRunState();
    if (state.phase !== PHASE.WAITING) return;
    if (Date.now() < state.nextAt - 1000) {
      await scheduler.scheduleNext(state.nextAt, () => tick().catch((err) => log.error(err)));
      return;
    }
    await patchRunState({ phase: PHASE.RUNNING, nextAt: 0, waitReason: '' });
    await advance();
  });
}

/** 看门狗：页面长时间没有回报。 */
export function onWatchdog() {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (!task || state.phase !== PHASE.RUNNING) return;
    const age = Date.now() - (task.stageSince || 0);
    if (task.stage === STAGE.OPENING || task.stage === STAGE.CHECKING) {
      if (age < WATCHDOG.open - 5000) return scheduler.setWatchdog(WATCHDOG.open - age);
      await notifyCancel(task.tabId);
      await handleFailure(task, REASON.TIMEOUT);
    } else if (task.stage === STAGE.SENDING) {
      if (age < WATCHDOG.sending - 5000) return scheduler.setWatchdog(WATCHDOG.sending - age);
      await notifyCancel(task.tabId);
      await handleFailure(task, REASON.NOT_CONFIRMED, { possiblySent: true });
    }
  });
}

// ---------- 内容脚本回报 ----------

/** WhatsApp 页面加载完成后询问：有没有需要继续的任务。 */
export function onContentReady(tabId, url) {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (state.phase !== PHASE.RUNNING || !task) return { task: null };
    if (task.tabId && task.tabId !== tabId) return { task: null };

    // 填好之后页面被刷新：可能已经发出，先核对。
    if (task.stage === STAGE.WAITING_SEND || task.stage === STAGE.SENDING) {
      await toChecking({ ...task, tabId }, `页面已刷新，正在核对 ${label(task)} 是否已经发出……`);
      return { task: null };
    }
    // 刚通过 /send 链接跳转过来：接着执行。
    const justNavigated = isSendUrlFor(url, task.phone) || Date.now() - (task.navigatedAt || 0) < NAV_GRACE_MS;
    if (justNavigated) {
      await patchRunState({ lastTabId: tabId, current: { ...task, tabId } });
      return { task };
    }
    // 打开过程中页面被刷新或改了地址：重新打开，超过次数按页面超时处理。
    if (task.attempts >= MAX_OPEN_ATTEMPTS) {
      await handleFailure(task, REASON.TIMEOUT);
      return { task: null };
    }
    await beginTask({ ...task, attempts: task.attempts + 1, tabId });
    return { task: null };
  });
}

/** 核对结果。 */
export function onContentChecked(tabId, { recordId, ok, found, text, reason, fatal, ...extra }) {
  return serial(async () => {
    const state = await getRunState();
    const task = currentFor(state, recordId, [STAGE.CHECKING]);
    if (!task) return {};
    await noteDriver(task, { type: 'content:checked', ok, reason, ...extra });
    log.step('核对结果', { phone: task.phone, result: !ok ? `${reason || '失败'}${extra.dialogText ? `（弹窗原文：${extra.dialogText}）` : ''}` : found ? '聊天记录里已有' : '没有发过' });
    if (!ok) {
      if (fatal) await stopInner(`${reason}。已停止。`);
      else await handleFailure(task, reason || '未知原因');
      return {};
    }
    if (found) {
      await markSent(task, text, 'checked');
      await scheduleAfter('checked');
      return {};
    }
    // 聊天记录里没有：确认没发出过，正常发送（沿用当时选中的开场白）。
    const record = await findRecord(recordId);
    if (!record) {
      await patchRunState({ current: null });
      await scheduleAfter('skipped');
      return {};
    }
    const sendText = task.text || chooseOpening(record, await getSettings());
    if (!sendText) {
      await stopInner('没有可用的开场白：请在设置里填写开场白模板，或在数据表的「话术模板」列填写。');
      return {};
    }
    await patchRunState((s) => ({ pendingChecks: withoutKey(s.pendingChecks, recordId) }));
    await beginTask({ ...task, stage: STAGE.OPENING, text: sendText, attempts: 1, tabId });
    return {};
  });
}

/** 对话打开结果。返回 action：'click' 自动发送 / 'wait' 等用户按回车 / 'none'。 */
export function onContentOpened(tabId, { recordId, ok, reason, fatal, usedFallback, ...extra }) {
  return serial(async () => {
    const state = await getRunState();
    const task = currentFor(state, recordId, [STAGE.OPENING]);
    if (!task) return { action: 'none' };
    await noteDriver(task, { type: 'content:opened', ok, reason, ...extra });
    log.step('对话打开结果', { phone: task.phone, result: ok ? '已填好内容' : `${reason || '失败'}${extra.dialogText ? `（弹窗原文：${extra.dialogText}）` : ''}` });
    if (ok) {
      const settings = await getSettings();
      const fill = usedFallback ? '（备用方式写入）' : '';
      if (settings.sendMode === SEND_MODE.MANUAL) {
        await scheduler.clearWatchdog();
        await patchRunState({
          current: { ...task, stage: STAGE.WAITING_SEND, stageSince: Date.now() },
          message: `内容已填好${fill}，请在 WhatsApp 里检查后按回车发送。`,
        });
        return { action: 'wait' };
      }
      // 先把「即将点击发送」写入 storage，再让页面点击；之后任何中断都会先核对，不会重发。
      await patchRunState({
        current: { ...task, stage: STAGE.SENDING, stageSince: Date.now() },
        message: `内容已填好${fill}，正在自动发送给 ${label(task)}……`,
      });
      await scheduler.setWatchdog(WATCHDOG.sending);
      return { action: 'click' };
    }
    if (fatal) {
      await stopInner(`${reason}。已停止，当前这条保持「未建联」。`);
      return { action: 'none' };
    }
    await handleFailure(task, reason || '未知原因');
    return { action: 'none' };
  });
}

/** 已确认消息发出。 */
export function onContentSent(tabId, { recordId, text, detectedBy }) {
  return serial(async () => {
    const state = await getRunState();
    const task = currentFor(state, recordId, [STAGE.WAITING_SEND, STAGE.SENDING]);
    if (!task) return {};
    await noteDriver(task, { type: 'content:sent' });
    if (detectedBy === 'text') log.step('按消息文字确认已发出（消息元素的选择器没找到，请做一次页面自检）', { phone: task.phone, level: 'warn' });
    await markSent(task, text, 'sent');
    await scheduleAfter('sent');
    return {};
  });
}

/** 发送阶段失败。possiblySent：可能已经发出（需要核对）。 */
export function onContentFailed(tabId, { recordId, reason, possiblySent, ...extra }) {
  return serial(async () => {
    const state = await getRunState();
    const task = currentFor(state, recordId, [STAGE.WAITING_SEND, STAGE.SENDING]);
    if (!task) return {};
    await noteDriver(task, { type: 'content:failed', reason, ...extra });
    if (String(reason).startsWith(REASON.MANUAL_TIMEOUT)) {
      // 30 分钟没按回车：停止；这条保持「发送中」，下次开始先核对聊天记录。
      await stopInner('等你手动发送已超过 30 分钟，发送已停止。');
      return {};
    }
    await handleFailure(task, reason || '未知原因', { possiblySent: Boolean(possiblySent) });
    return {};
  });
}

// ---------- 浏览器事件 ----------

/** WhatsApp 标签页被关闭：停止发送。 */
export function onTabRemoved(tabId) {
  return serial(async () => {
    const state = await getRunState();
    if (state.current?.tabId === tabId) await stopInner('WhatsApp 标签页已关闭，发送已停止。');
  });
}

/** 浏览器重新启动：停止，等用户重新点「开始」（中断的「发送中」会先核对）。 */
export function onBrowserStartup() {
  return serial(async () => {
    const state = await getRunState();
    if (state.phase !== PHASE.IDLE || state.current) {
      await stopInner('浏览器重新启动，发送已停止，请重新点击「开始」。');
    }
  });
}

// ---------- wa-js 驱动事件 ----------

/** 页面加载时 wa-js 初始化失败（尚无任务时也会报告）：切回 DOM。 */
export function onDriverInitFailed(tabId, { reason }) {
  return serial(async () => {
    const settings = await getSettings();
    if (settings.sendDriver === DRIVER.WAJS) await fallbackToDom(`初始化失败（${reason}）`);
  });
}

/** 连接状态变化：封禁类状态立即停止所有发送，并记录 blocked，解除前不能开始。 */
export function onStreamMode(tabId, { mode }) {
  return serial(async () => {
    if (!BLOCK_MODES.includes(String(mode))) return;
    const blocked = { mode: String(mode), at: formatDateTime() };
    log.step('检测到封禁类连接状态，停止一切发送', { level: 'error', result: String(mode) });
    await stopInner(blockedMessage(blocked));
    await patchRunState({ blocked });
  });
}

/** 用户确认账号已恢复正常后解除提示。 */
export function clearBlock() {
  return serial(async () => {
    await patchRunState({ blocked: null, message: '已解除账号异常提示。' });
    return getRunState();
  });
}

export function dismissDriverNotice() {
  return serial(async () => {
    await patchRunState({ driverNotice: '' });
    return getRunState();
  });
}
