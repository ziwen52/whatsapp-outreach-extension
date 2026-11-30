// 发送队列（人工确认模式）。
// 流程：开始 → 取第一条待发送 → 状态改「发送中」→ 打开对话并填好内容 → 用户按回车 → 确认已发出
//       → 写入「已发送」、发送时间、已发内容 → 自动进入下一条。
// 运行状态全部存在 chrome.storage.local 的 run_state 键（service worker 重启后可恢复），结构：
//   { mode: 'idle'|'running', current: 当前任务|null, lastTabId, message: 给用户看的提示, today: { date, count } }
// 当前任务：{ recordId, phone, name, text, stage: 'opening'|'waiting_send', attempts, navigatedAt, tabId }
// 所有队列操作用同一把锁串行执行，避免「跳过」与「已发出」等消息同时处理。
import * as ds from '../datasource/index.js';
import { STATUS } from '../datasource/index.js';
import { KEYS, get, update, withLock, getSettings } from '../shared/storage.js';
import { chooseOpening } from '../shared/template.js';
import { buildSendUrl } from '../content/whatsapp-driver.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('队列');

export const STAGE = Object.freeze({ OPENING: 'opening', WAITING_SEND: 'waiting_send' });

const WA_URL_PATTERN = 'https://web.whatsapp.com/*';
const MAX_OPEN_ATTEMPTS = 3;
// 跳转后这么久之内加载的页面，即使地址已不是 /send（例如被重定向），也视为刚跳转过来的页面。
const NAV_GRACE_MS = 60_000;
const NEXT_DELAY_MS = 1200;
const QUEUE_LOCK = 'wa-outreach:queue';

const DEFAULT_RUN_STATE = Object.freeze({ mode: 'idle', current: null, lastTabId: null, message: '', today: { date: '', count: 0 } });

const serial = (fn) => withLock(QUEUE_LOCK, fn);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function normalizeState(raw) {
  const state = { ...DEFAULT_RUN_STATE, ...(raw || {}) };
  if (state.today?.date !== todayKey()) state.today = { date: todayKey(), count: 0 };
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

async function safeUpdateRecord(id, fields) {
  try {
    await ds.updateRecord(id, fields);
  } catch (err) {
    log.warn('更新记录失败（可能已被删除）：', id, err.message);
  }
}

/** 异常中断留下的「发送中」记录改回「待发送」。 */
async function revertStaleSending() {
  const records = await ds.listAll();
  for (const r of records) {
    if (r.状态 === STATUS.SENDING) await safeUpdateRecord(r.id, { 状态: STATUS.PENDING });
  }
}

async function notifyCancel(tabId) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'wa:cancel' });
  } catch {
    // 页面可能已关闭或正在加载，忽略。
  }
}

/** 在 WhatsApp 标签页里打开对话：优先让内容脚本跳转，失败时直接改标签页地址；没有标签页就新建。 */
async function openInWhatsAppTab(task, preferredTabId) {
  const url = buildSendUrl(task.phone, task.text);
  const tabs = await chrome.tabs.query({ url: WA_URL_PATTERN });
  let tab = tabs.find((t) => t.id === preferredTabId) || tabs[0];
  if (!tab) {
    tab = await chrome.tabs.create({ url, active: true });
    return tab.id;
  }
  let handled = false;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'wa:open', phone: task.phone, text: task.text });
    handled = Boolean(res?.ok);
  } catch {
    handled = false; // 内容脚本还没注入（例如扩展刚重新加载）
  }
  if (!handled) await chrome.tabs.update(tab.id, { url });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  return tab.id;
}

/** 处理下一条待发送记录。调用方必须持有队列锁。 */
async function advance() {
  const state = await getRunState();
  if (state.mode !== 'running') return;

  const [record] = await ds.listPending();
  if (!record) {
    await patchRunState({ mode: 'idle', current: null, message: '没有待发送的记录了，已全部处理完。' });
    return;
  }
  const settings = await getSettings();
  const text = chooseOpening(record, settings);
  if (!text) {
    await patchRunState({
      mode: 'idle',
      current: null,
      message: '没有可用的开场白：请在设置里填写开场白模板，或在数据表的「话术模板」列填写。',
    });
    return;
  }

  await ds.updateRecord(record.id, { 状态: STATUS.SENDING });
  const task = {
    recordId: record.id,
    phone: record.手机号,
    name: record.客户名,
    text,
    stage: STAGE.OPENING,
    attempts: 1,
    navigatedAt: Date.now(),
    tabId: null,
  };
  // 先把任务状态存好，再跳转页面；页面加载后由 content.js 接着执行。
  await patchRunState({ current: task, message: '正在打开对话……' });
  try {
    const tabId = await openInWhatsAppTab(task, state.lastTabId);
    await patchRunState((s) => ({
      lastTabId: tabId,
      current: s.current?.recordId === task.recordId ? { ...s.current, tabId } : s.current,
    }));
  } catch (err) {
    log.error('打开 WhatsApp 失败', err);
    await safeUpdateRecord(task.recordId, { 状态: STATUS.PENDING });
    await patchRunState({ mode: 'idle', current: null, message: `打开 WhatsApp 失败：${err.message}` });
  }
}

async function finishFailed(task, reason) {
  await safeUpdateRecord(task.recordId, { 状态: STATUS.FAILED, 失败原因: reason });
  await patchRunState({ current: null, message: `${label(task)}：${reason}（已标记为失败）` });
}

async function stopInner(message) {
  const state = await getRunState();
  if (state.current) {
    await safeUpdateRecord(state.current.recordId, { 状态: STATUS.PENDING });
    await notifyCancel(state.current.tabId);
  }
  await patchRunState({ mode: 'idle', current: null, message });
}

// ---------- 对外操作（侧边栏） ----------

export function start() {
  return serial(async () => {
    const state = await getRunState();
    if (state.mode === 'running') return state;
    await revertStaleSending();
    await patchRunState({ mode: 'running', current: null, message: '已开始。' });
    await advance();
    return getRunState();
  });
}

export function stop() {
  return serial(async () => {
    await stopInner('已停止。当前这条已改回「待发送」。');
    return getRunState();
  });
}

export function skip() {
  return serial(async () => {
    const state = await getRunState();
    if (!state.current) return state;
    await safeUpdateRecord(state.current.recordId, { 状态: STATUS.SKIPPED });
    await notifyCancel(state.current.tabId);
    await patchRunState({ current: null, message: `已跳过 ${label(state.current)}。` });
    await advance();
    return getRunState();
  });
}

// ---------- 内容脚本回报 ----------

function isSendUrlFor(url, phone) {
  try {
    const u = new URL(url);
    return u.pathname.startsWith('/send') && u.searchParams.get('phone') === phone;
  } catch {
    return false;
  }
}

/** WhatsApp 页面加载完成后询问：有没有需要继续的任务。 */
export function onContentReady(tabId, url) {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (state.mode !== 'running' || !task) return { task: null };
    if (task.tabId && task.tabId !== tabId) return { task: null };

    // 刚通过 /send 链接跳转过来：接着等待对话打开。
    const justNavigated = isSendUrlFor(url, task.phone) || Date.now() - (task.navigatedAt || 0) < NAV_GRACE_MS;
    if (task.stage === STAGE.OPENING && justNavigated) {
      await patchRunState({ lastTabId: tabId, current: { ...task, tabId } });
      return { task };
    }

    // 页面被手动刷新或打开了别的地址：重新打开这条的对话，超过次数则记为页面超时。
    if (task.attempts >= MAX_OPEN_ATTEMPTS) {
      await finishFailed(task, '页面超时');
      await advance();
      return { task: null };
    }
    const next = { ...task, stage: STAGE.OPENING, attempts: task.attempts + 1, navigatedAt: Date.now(), tabId };
    await patchRunState({ lastTabId: tabId, current: next, message: '页面已刷新，正在重新打开对话……' });
    return { task: next, navigate: true };
  });
}

/** 对话打开的结果。 */
export function onContentOpened(tabId, { recordId, ok, reason, fatal, usedFallback }) {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (!task || task.recordId !== recordId) return {};
    if (ok) {
      await patchRunState({
        current: { ...task, stage: STAGE.WAITING_SEND },
        message: `内容已填好${usedFallback ? '（备用方式写入）' : ''}，请在 WhatsApp 里检查后按回车发送。`,
      });
      return {};
    }
    if (fatal) {
      await safeUpdateRecord(task.recordId, { 状态: STATUS.PENDING });
      await patchRunState({ mode: 'idle', current: null, message: `${reason}。已停止，当前这条保持「待发送」。` });
      return {};
    }
    await finishFailed(task, reason || '未知原因');
    await sleep(NEXT_DELAY_MS);
    await advance();
    return {};
  });
}

/** 已确认消息发出。 */
export function onContentSent(tabId, { recordId, text }) {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (!task || task.recordId !== recordId) return {};
    await safeUpdateRecord(task.recordId, {
      状态: STATUS.SENT,
      发送时间: formatDateTime(),
      已发内容: text || task.text,
      失败原因: '',
    });
    await patchRunState((s) => ({
      current: null,
      today: { date: todayKey(), count: s.today.count + 1 },
      message: `已发送给 ${label(task)}。`,
    }));
    await sleep(NEXT_DELAY_MS);
    await advance();
    return {};
  });
}

/** 发出后确认失败（例如一直显示时钟）。 */
export function onContentFailed(tabId, { recordId, reason }) {
  return serial(async () => {
    const state = await getRunState();
    const task = state.current;
    if (!task || task.recordId !== recordId) return {};
    await finishFailed(task, reason || '未知原因');
    await sleep(NEXT_DELAY_MS);
    await advance();
    return {};
  });
}

// ---------- 浏览器事件 ----------

/** WhatsApp 标签页被关闭：停止发送。 */
export function onTabRemoved(tabId) {
  return serial(async () => {
    const state = await getRunState();
    if (state.mode === 'running' && state.current?.tabId === tabId) {
      await stopInner('WhatsApp 标签页已关闭，发送已停止。当前这条已改回「待发送」。');
    }
  });
}

/** 浏览器重新启动：上次没完成的任务改回待发送，进入空闲状态。 */
export function onBrowserStartup() {
  return serial(async () => {
    const state = await getRunState();
    if (state.mode === 'running' || state.current) {
      await revertStaleSending();
      await patchRunState({ mode: 'idle', current: null, message: '浏览器重新启动，发送已停止，请重新点击「开始」。' });
    }
  });
}
