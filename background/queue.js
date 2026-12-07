// 发送队列状态机。
//
// 记录状态：未建联 → 发送中 → 待跟进（还有下一轮）/ 已结束-无回复（最后一轮发完）/ 已建联·等待回复（总轮数为 1）
//           / 号码未注册 / 发送失败（另有 跳过；客户回复后改为 主动联系·等待Amazon主页，回复拒绝词改为 已拒绝）。
// 表格里的自定义状态（手动判断的进度）不会被处理，也不会被改动。
//
// 自动跟进：「待跟进」且「下次跟进时间」已到的记录，先进入 followup_check 阶段实时读取聊天记录：
//   对方已回复 → 改为已回复（含拒绝词则已拒绝 + 黑名单），不发送；没回复 → 发下一轮话术（轮次 +1）；
//   读取失败 → 不发送，推迟 1 小时。宁可少发，绝不在客户已回复的情况下误发。
// 回复后跟进（设置 replyFollowUpRounds，默认关闭）：达人回复过、我也回了，之后达人一直没动静，到时间后同样先实时读聊天记录，
//   我最后一条消息之后达人没发过任何消息才发（话术用「回复后第 N 次跟进」，没有就用「第 N+1 轮跟进」）；发送期间记录临时改
//   「发送中」，发完恢复原状态。达人再发消息次数就清零。
// 发送模式（设置 sendMode）：
//   manual 人工确认：填好内容后等用户按回车；
//   batch  批次半自动：自动点击发送，每发完一批暂停，等用户点「继续」；
//   auto   全自动：自动点击发送，每批之间自动休息。
//
// 运行阶段 phase：idle 空闲 / running 正在处理一条 / waiting 等待下一条（闹钟） / paused 暂停等「继续」。
// 当前任务 stage：
//   checking     断点续发：打开对话（不预填）核对聊天记录里是否已有这条消息
//   followup_check 自动跟进前：读取聊天记录，确认上次发送之后对方有没有回复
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
import { STATUS, isContacted, FOLLOW_UP_COLUMNS, isFollowUpStopped, coopOptions } from '../datasource/index.js';
import { logEvent, EVENT } from '../shared/events.js';
import { KEYS, get, update, withLock, getSettings, saveSettings } from '../shared/storage.js';
import { getLibrary, chooseOpener, allOpenerTexts, followUpCandidates, findScriptId, scriptsFor, renderScript, PURPOSE } from '../shared/scripts.js';
import { getCoopState, patchCoopState, noteStageChange, notePluginSend, addAction, noteOutgoing, patchReplyFollow } from '../shared/coop-state.js';
import * as coop from './coop.js';
import { normalizePhone } from '../shared/phone.js';
import {
  totalRounds,
  nextFollowUpAt,
  waitAfterRound,
  parseDateTime,
  formatDateTime as fmt,
  sentRounds,
  chooseFollowUp,
  matchRefusal,
  lastMessageText,
  replyFollowDue,
  chooseReplyFollow,
} from '../shared/followup.js';
import { blacklistSet, addToBlacklist } from '../shared/blacklist.js';
import { buildSendUrl, REASON, DRIVER, withTimeout } from '../content/drivers/common.js';
import * as scheduler from './scheduler.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('队列');

export const PHASE = Object.freeze({ IDLE: 'idle', RUNNING: 'running', WAITING: 'waiting', PAUSED: 'paused' });
export const STAGE = Object.freeze({
  CHECKING: 'checking',
  FU_CHECK: 'followup_check',
  OPENING: 'opening',
  WAITING_SEND: 'waiting_send',
  SENDING: 'sending',
});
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
const FOLLOWUP_RETRY_MS = 3_600_000; // 跟进前读取聊天失败：推迟 1 小时
const WINDOW_JITTER_MS = 20 * 60_000; // 等到时间段开始后，再随机等 0~20 分钟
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
  pendingChecks: {}, // recordId → { text, round, kind, prevStatus }（下次核对用；旧版本是开场白文字）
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
  const text = task.stage === STAGE.CHECKING || task.stage === STAGE.FU_CHECK ? '' : task.text;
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

function makeTask(record, stage, { text = '', templateId = '', checkTexts = [], retries = 0, round = 1, kind = 'new', prevStatus = STATUS.PENDING, since = 0 } = {}) {
  return {
    templateId, // 这次发的话术 ID（发送日志、话术统计用）
    round, // 这次发的是第几轮（1 = 初次打招呼）
    kind, // new 新建联 / followup 跟进 / nudge 停留提醒 / replyfollow 回复后跟进
    prevStatus, // 还没发出就停止时恢复成这个状态
    since, // 跟进确认：上次发送时间（毫秒）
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
  const fuWhat = t.kind === 'replyfollow' ? `回复后第 ${t.round} 次跟进` : `第 ${t.round} 轮`;
  const what =
    t.stage === STAGE.CHECKING
      ? '核对是否已发过'
      : t.stage === STAGE.FU_CHECK
        ? `跟进前确认是否已回复（准备发${fuWhat}）`
        : t.kind === 'replyfollow'
          ? `打开对话（回复后第 ${t.round} 次跟进）`
          : t.round > 1
            ? `打开对话（第 ${t.round} 轮跟进）`
            : '打开对话';
  log.step(what, {
    phone: t.phone,
    result: `驱动 ${t.driver}，号码共 ${String(t.phone).length} 位（前 ${String(t.phone).slice(0, 2)}）${t.attempts > 1 ? `，第 ${t.attempts} 次打开` : ''}${t.retries ? `，重试 ${t.retries}` : ''}`,
  });
  // 要发出的文字先记下来：页面回报「自己发出的消息」时就知道是插件发的（不是我手动回复，不算人工接管）
  if (t.stage === STAGE.OPENING && t.text) await notePluginSend(t.phone, t.text, 'text');
  const state = await patchRunState({
    phase: PHASE.RUNNING,
    current: t,
    nextAt: 0,
    waitReason: '',
    message:
      t.stage === STAGE.CHECKING
        ? `正在核对 ${label(t)} 是否已经发过……`
        : t.stage === STAGE.FU_CHECK
          ? `正在读取 ${label(t)} 的聊天记录，确认是否已回复（准备${t.kind === 'replyfollow' ? `回复后第 ${t.round} 次跟进` : `第 ${t.round} 轮跟进`}）……`
          : `正在打开 ${label(t)} 的对话${t.round > 1 ? `（第 ${t.round} 轮跟进）` : ''}……`,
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
  if (task.text) await patchRunState((s) => ({ pendingChecks: { ...s.pendingChecks, [task.recordId]: checkInfo(task) } }));
  await beginTask(t);
  if (message) await patchRunState({ message });
}

// ---------- 调度 ----------

const WAIT_LABEL = {
  interval: '间隔等待',
  batchRest: '批间休息',
  window: '等待发送时间段',
  retry: '稍后重试',
  short: '短暂等待',
  followup: '等待下一条跟进',
  daily: '已达每日上限，等到明天',
};

/** 中断时记下的核对信息（下次开始先核对，没发过就用同一轮、同一条话术重发）。 */
function checkInfo(task) {
  return { text: task.text, templateId: task.templateId || '', round: task.round || 1, kind: task.kind || 'new', prevStatus: task.prevStatus || STATUS.PENDING, ...(task.anchor != null ? { anchor: task.anchor } : {}) };
}

function readCheckInfo(value) {
  if (!value) return null;
  return typeof value === 'string' ? { text: value, round: 1, kind: 'new', prevStatus: STATUS.PENDING } : value;
}

const jitter = (max) => Math.floor(Math.random() * max);

/** 明天允许发送时间段的开始时间（毫秒）。 */
function nextDayStart(settings) {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  const win = scheduler.checkWindow(settings, d);
  return win.inside ? d.getTime() : win.nextStart.getTime();
}

/** 跟进历史：每个号码收到过的话术（防止同一客户收到重复话术）。 */
async function usedTexts(phone) {
  return (await get(KEYS.FOLLOWUP_HISTORY, {}))[phone] || [];
}

function rememberText(phone, text) {
  if (!phone || !text) return Promise.resolve();
  return update(KEYS.FOLLOWUP_HISTORY, {}, (h) => ({ value: { ...h, [phone]: [...(h[phone] || []), text].slice(-20) }, result: null }));
}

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
      await safeUpdateRecord(task.recordId, { 状态: task.prevStatus || STATUS.PENDING });
      pendingChecks = withoutKey(pendingChecks, task.recordId);
    } else if (task.stage === STAGE.FU_CHECK) {
      // 只是在读聊天记录，还没改状态，什么都不用恢复
    } else {
      if (task.text) pendingChecks = { ...pendingChecks, [task.recordId]: checkInfo(task) };
      extra = `\n${label(task)} 保持「发送中」，下次开始时会先核对是否已发出，不会重复发送。`;
    }
    await notifyCancel(task.tabId);
  }
  if (state.retry && state.retry.stage !== STAGE.FU_CHECK) await safeUpdateRecord(state.retry.recordId, { 状态: state.retry.prevStatus || STATUS.PENDING });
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
    if (state.today.count >= settings.dailyLimit) {
      await advance(); // 由 advance 给出上限提示（有待跟进时等到明天，否则停止）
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

/**
 * 选出下一条：重试 → 中断的「发送中」（先核对）→ 到期的「待跟进」和「未建联」（按设置决定谁优先）。
 * - 黑名单里的号码：未建联的标「跳过」，待跟进的标「已拒绝」；
 * - 同号码已建联过的「未建联」标「跳过」；
 * - 已经发满总轮数的「待跟进」标「已结束-无回复」；
 * - 单次会话上限只限制新建联，不限制跟进。
 */
async function pickNext(state, settings) {
  const records = await ds.listAll();
  const now = Date.now();
  const skipped = [];
  if (state.retry) {
    const r = records.find((x) => x.id === state.retry.recordId);
    const okStatus = [STATUS.SENDING, STATUS.PENDING, STATUS.FOLLOW_UP];
    if (r && okStatus.includes(r.状态)) {
      return { record: r, kind: state.retry.stage === STAGE.CHECKING ? 'check' : 'retry', retry: state.retry, skipped };
    }
  }
  const unsure = records.find((r) => r.状态 === STATUS.SENDING);
  if (unsure) return { record: unsure, kind: 'check', skipped };

  const black = await blacklistSet();
  const total = totalRounds(settings);

  // 到期的待跟进
  const due = [];
  let nextFollowUp = Infinity;
  for (const r of records) {
    if (r.状态 !== STATUS.FOLLOW_UP) continue;
    if (isFollowUpStopped(r, settings)) {
      await safeUpdateRecord(r.id, { 状态: STATUS.SENT, 下次跟进时间: '' });
      skipped.push({ record: r, reason: `阶段是「${r.阶段}」，不再跟进` });
      continue;
    }
    if (black.has(r.手机号)) {
      await safeUpdateRecord(r.id, { 状态: STATUS.REFUSED, 下次跟进时间: '', 失败原因: '号码在黑名单里，不再联系' });
      skipped.push({ record: r, reason: '号码在黑名单里' });
      continue;
    }
    if (sentRounds(r) >= total) {
      await safeUpdateRecord(r.id, { 状态: STATUS.ENDED_NO_REPLY, 下次跟进时间: '' });
      skipped.push({ record: r, reason: `已发满 ${total} 轮` });
      continue;
    }
    if (settings.followUpPaused) continue;
    const at = parseDateTime(r.下次跟进时间);
    const dueAt = Number.isNaN(at) ? now : at; // 手动改回「待跟进」且没有时间：立即跟进
    if (dueAt <= now) due.push({ r, dueAt });
    else nextFollowUp = Math.min(nextFollowUp, dueAt);
  }
  due.sort((a, b) => a.dueAt - b.dueAt);

  // 新建联
  let fresh = null;
  const sessionFull = state.session.count >= settings.sessionLimit;
  const sentPhones = new Set(records.filter((r) => isContacted(r.状态)).map((r) => r.手机号));
  for (const r of records) {
    if (r.状态 !== STATUS.PENDING) continue;
    if (r.手机号 && black.has(r.手机号)) {
      await safeUpdateRecord(r.id, { 状态: STATUS.SKIPPED, 失败原因: '号码在黑名单里，不再联系' });
      skipped.push({ record: r, reason: '号码在黑名单里' });
      continue;
    }
    if (r.手机号 && sentPhones.has(r.手机号)) {
      await safeUpdateRecord(r.id, { 状态: STATUS.SKIPPED, 失败原因: '该号码已经建联过（表格里有同号码的其他记录），自动跳过' });
      skipped.push({ record: r, reason: '号码已建联过' });
      continue;
    }
    if (!sessionFull) fresh = r;
    break;
  }

  const followUp = due[0]?.r || null;
  // 合作阶段停留提醒：排在跟进后面，和跟进一样共用每日上限
  const nudges = await dueNudges(records, settings, now);
  const nudge = nudges.due[0] || null;
  nextFollowUp = Math.min(nextFollowUp, nudges.next);
  // 回复后跟进：排在停留提醒后面
  const rfs = await dueReplyFollows(records, settings, now);
  const replyFollow = rfs.due[0] || null;
  nextFollowUp = Math.min(nextFollowUp, rfs.next);
  const followFirst = settings.followUpPriority !== 'new';
  const order = followFirst ? ['followup', 'nudge', 'replyfollow', 'new'] : ['new', 'followup', 'nudge', 'replyfollow'];
  const available = { followup: followUp, nudge: nudge?.r || null, replyfollow: replyFollow?.r || null, new: fresh };
  const pick = order.find((k) => available[k]) || null;
  const hasFreshLeft = records.some((r) => r.状态 === STATUS.PENDING && !black.has(r.手机号));
  return {
    record: pick ? available[pick] : null,
    kind: pick,
    nudge: pick === 'nudge' ? nudge : null,
    replyFollow: pick === 'replyfollow' ? replyFollow : null,
    skipped,
    nextFollowUp,
    sessionFull: sessionFull && hasFreshLeft,
  };
}

// ---------- 合作阶段停留提醒 ----------
// 设置 coopNudges：{ 阶段: { value, unit, max } }。达人在这个阶段停留超过这么久、期间没发过消息，
// 就发一条用途是「停留提醒」、适用于这个阶段的话术；最多 max 次，之后只弹通知给我。
// 发送走和跟进一样的流程（时间段、每日上限、间隔、绝不重复发送）；发送期间记录临时改「发送中」，发完恢复原状态。

const NUDGE_RETRY_MS = 3_600_000;

function nudgeWait(cfg) {
  return waitAfterRound({ followUpWaits: [{ value: cfg.value, unit: cfg.unit }] }, 1);
}

/** 到期的停留提醒：{ due: [{ r, dueAt, cfg, st }], next }。顺便初始化没记录过的阶段、发「提醒次数用完」的通知。 */
async function dueNudges(records, settings, now = Date.now()) {
  const configs = settings.coopNudges || {};
  const out = { due: [], next: Infinity };
  if (settings.followUpPaused || !Object.values(configs).some((c) => Number(c?.value) > 0)) return out;
  const cs = await getCoopState();
  const ar = await get(KEYS.AUTOREPLY_STATE, null);
  const black = await blacklistSet();
  for (const r of records) {
    const stage = String(r.合作阶段 ?? '').trim();
    const cfg = configs[stage];
    if (!stage || !(Number(cfg?.value) > 0) || !r.手机号) continue;
    if (black.has(r.手机号) || [STATUS.REFUSED, STATUS.SENDING, STATUS.FOLLOW_UP, STATUS.NOT_REGISTERED].includes(r.状态)) continue;
    const st = cs.stageSince[r.手机号];
    if (!st || st.stage !== stage) {
      // 第一次看到这位达人在这个阶段（例如在飞书里直接改的）：从现在开始算
      await noteStageChange(r.手机号, stage, now);
      continue;
    }
    const t = cs.takeover[r.手机号];
    if (t && (!t.until || t.until > now)) continue; // 人工跟进中
    const max = Math.max(1, Number(cfg.max) || 2);
    const lastIncoming = Number(ar?.contacts?.[r.手机号]?.lastIncomingAt) || 0;
    const dueAt = Math.max(st.since, st.lastNudgeAt || 0, lastIncoming) + nudgeWait(cfg);
    const at = Math.max(dueAt, st.nextTryAt || 0);
    if (st.nudges >= max) {
      if (!st.notified && dueAt <= now) {
        await coop.notify(`nudge-max:${r.手机号}`, `${r.客户名 || r.手机号} 需要你跟进`, `在「${stage}」已经提醒 ${st.nudges} 次，对方还没有动静，插件不再自动提醒。`);
        await patchCoopState((s) => ({ stageSince: { ...s.stageSince, [r.手机号]: { ...s.stageSince[r.手机号], notified: true } } }));
      }
      continue;
    }
    if (at <= now) out.due.push({ r, dueAt: at, cfg, st });
    else out.next = Math.min(out.next, at);
  }
  out.due.sort((a, b) => a.dueAt - b.dueAt);
  return out;
}

/** 推迟这位达人的停留提醒（没话术、发送失败时）。 */
function postponeNudge(phone, ms = NUDGE_RETRY_MS) {
  return patchCoopState((s) => (s.stageSince[phone] ? { stageSince: { ...s.stageSince, [phone]: { ...s.stageSince[phone], nextTryAt: Date.now() + ms } } } : {}));
}

// ---------- 回复后跟进 ----------
// 达人回复过、我最后一条消息比达人的新、之后达人一直没动静 → 按设置的次数和等待时间自动跟进（shared/followup.js 的 replyFollowDue）。
// 这个阶段设置了停留提醒的不发（交给停留提醒，免得一天收到两条）；人工跟进中、黑名单、停止跟进的阶段不发。

const RF_SKIP_STATUS = [STATUS.PENDING, STATUS.SENDING, STATUS.FOLLOW_UP, STATUS.REFUSED, STATUS.NOT_REGISTERED, STATUS.FAILED, STATUS.SKIPPED];
const msOf = (text) => {
  const t = parseDateTime(text);
  return Number.isNaN(t) ? 0 : t;
};

/** 达人最后一条消息的时间：实时收到的、数据表「最后回复时间」、跟进前读到的，取最新的。 */
function lastIncomingFor(r, ar, cs) {
  return Math.max(Number(ar?.contacts?.[r.手机号]?.lastIncomingAt) || 0, msOf(r.最后回复时间), Number(cs.replyFollow[r.手机号]?.seenIncomingAt) || 0);
}

/** 我最后一条消息的时间：页面报告的（插件和手动发的都算）、数据表里插件的发送时间，取最新的。 */
function lastOutFor(r, cs) {
  return Math.max(Number(cs.lastOut[r.手机号]) || 0, msOf(r.上次发送时间), msOf(r.发送时间));
}

/** 到期的回复后跟进：{ due: [{ r, dueAt, count, anchor, lastOutAt }], next }。顺便发「次数用完」的通知。 */
async function dueReplyFollows(records, settings, now = Date.now()) {
  const out = { due: [], next: Infinity };
  if (settings.followUpPaused || !(Number(settings.replyFollowUpRounds) > 0)) return out;
  const cs = await getCoopState();
  const ar = await get(KEYS.AUTOREPLY_STATE, null);
  const black = await blacklistSet();
  const nudgeCfg = settings.coopNudges || {};
  const seen = new Set();
  for (const r of records) {
    const phone = r.手机号;
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    if (black.has(phone) || RF_SKIP_STATUS.includes(r.状态) || isFollowUpStopped(r, settings)) continue;
    const stage = String(r.合作阶段 ?? '').trim();
    if (stage && Number(nudgeCfg[stage]?.value) > 0) continue; // 这个阶段由停留提醒负责
    const t = cs.takeover[phone];
    if (t && (!t.until || t.until > now)) continue; // 人工跟进中
    const lastOutAt = lastOutFor(r, cs);
    const d = replyFollowDue(settings, { lastIncomingAt: lastIncomingFor(r, ar, cs), lastOutAt, rf: cs.replyFollow[phone] }, now);
    if (d.state === 'max') {
      if (!d.notified && d.dueAt <= now) {
        await coop.notify(`rf-max:${phone}`, `${r.客户名 || phone} 需要你跟进`, `对方回复过，之后已经自动跟进 ${d.count} 次还没有动静，插件不再自动跟进。`);
        await patchReplyFollow(phone, () => ({ anchor: d.anchor, count: d.count, notified: true }));
      }
      continue;
    }
    if (d.state === 'due') out.due.push({ r, dueAt: d.dueAt, count: d.count, anchor: d.anchor, lastOutAt });
    else if (d.state === 'wait') out.next = Math.min(out.next, d.dueAt);
  }
  out.due.sort((a, b) => a.dueAt - b.dueAt);
  return out;
}

/** 推迟这位达人的回复后跟进（读聊天记录失败、没话术、发送失败时）。 */
function postponeReplyFollow(phone, anchor, ms = FOLLOWUP_RETRY_MS) {
  return patchReplyFollow(phone, (rf) => (rf.anchor === anchor ? { nextTryAt: Date.now() + ms } : { anchor, count: 0, lastAt: 0, notified: false, nextTryAt: Date.now() + ms }));
}

/** 处理下一条。调用方必须持有队列锁。 */
async function advance() {
  const state = await getRunState();
  if (state.phase !== PHASE.RUNNING && state.phase !== PHASE.WAITING) return;
  if (state.current) return;
  const settings = await getSettings();

  if (state.today.count >= settings.dailyLimit) {
    const anyFollowUp = !settings.followUpPaused && (await ds.listAll()).some((r) => r.状态 === STATUS.FOLLOW_UP && !isFollowUpStopped(r, settings));
    const msg = `今日已发 ${state.today.count} 条，达到每日上限 ${settings.dailyLimit} 条。`;
    if (anyFollowUp) {
      const at = nextDayStart(settings) + jitter(WINDOW_JITTER_MS);
      await waitUntil(at, 'daily', `${msg}还有待跟进的客户，明天 ${fmt(at).slice(11, 16)} 左右自动继续。`);
    } else {
      await stopInner(`${msg}已停止，明天会自动重置计数。`);
    }
    return;
  }
  const win = scheduler.checkWindow(settings);
  if (!win.inside) {
    const at = win.nextStart.getTime() + jitter(WINDOW_JITTER_MS);
    await waitUntil(at, 'window', `现在不在允许发送的时间段（${settings.windowStart}–${settings.windowEnd}），将在 ${fmt(at)} 左右自动继续。`);
    return;
  }

  const next = await pickNext(state, settings);
  if (next.skipped.length) {
    await patchRunState((s) => ({
      recent: next.skipped.reduce((list, { record, reason }) => withRecent(list, record, '跳过', reason), s.recent),
    }));
  }
  const record = next.record;
  if (!record) {
    if (Number.isFinite(next.nextFollowUp)) {
      const at = next.nextFollowUp;
      await waitUntil(at, 'followup', `${next.sessionFull ? '本次会话的新建联已达上限；' : ''}暂时没有要发的，下一条跟进在 ${fmt(at)}。`);
    } else if (next.sessionFull) {
      await stopInner(`本次会话已发 ${state.session.count} 条，达到单次会话上限 ${settings.sessionLimit} 条，已停止。`);
    } else {
      await stopInner('没有「未建联」或到期的「待跟进」记录了，已全部处理完。');
    }
    return;
  }

  if (next.kind === 'check') {
    const info = readCheckInfo(state.pendingChecks[record.id]) || (next.retry ? { text: next.retry.text, round: next.retry.round, kind: next.retry.kind, prevStatus: next.retry.prevStatus, anchor: next.retry.anchor } : null);
    const remembered = info?.text || '';
    const checkTexts = unique([remembered, record.已发内容, ...allOpenerTexts(record, settings, await getLibrary(settings)), ...(await usedTexts(record.手机号))]);
    await patchRunState({ retry: null });
    await beginTask({
      ...makeTask(record, STAGE.CHECKING, {
        text: remembered,
        templateId: info?.templateId || '',
        checkTexts,
        retries: next.retry?.retries ?? 0,
        round: info?.round || 1,
        kind: info?.kind || 'new',
        prevStatus: info?.prevStatus || STATUS.PENDING,
      }),
      ...(info?.anchor != null ? { anchor: info.anchor } : {}),
    });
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

  if (next.kind === 'nudge') {
    // 停留提醒：选一条适用于这个阶段、这位达人没收到过的「停留提醒」话术
    const stage = String(record.合作阶段 ?? '').trim();
    const squash = (t) => String(t).replace(/\s+/g, ' ').trim();
    const used = new Set((await usedTexts(record.手机号)).map(squash));
    const candidates = scriptsFor(await getLibrary(settings), PURPOSE.NUDGE, record)
      .map((s) => ({ id: s.id, ...renderScript(s, record, settings) }))
      .filter((c) => c.text && !used.has(squash(c.text)));
    if (!candidates.length) {
      await postponeNudge(record.手机号, 86_400_000);
      await coop.notify(`nudge-none:${stage}`, `「${stage}」没有可用的停留提醒话术`, `${record.客户名 || record.手机号} 在「${stage}」停留太久了，但话术管理里没有适用的「停留提醒」话术（或都发过了）。请新建一条，或手动跟进。`, { throttleMs: 86_400_000 });
      await patchRunState((s) => ({ recent: withRecent(s.recent, record, '跳过', `「${stage}」没有可用的停留提醒话术`) }));
      await waitUntil(Date.now() + DELAY.short, 'short');
      return;
    }
    const pickOne = candidates[Math.floor(Math.random() * candidates.length)];
    await ds.updateRecord(record.id, { 状态: STATUS.SENDING });
    await patchRunState({ retry: null });
    await beginTask(makeTask(record, STAGE.OPENING, { text: pickOne.text, templateId: pickOne.id, kind: 'nudge', round: (next.nudge?.st?.nudges || 0) + 1, prevStatus: record.状态 }));
    return;
  }

  if (next.kind === 'replyfollow') {
    // 回复后跟进：先实时读聊天记录，确认我最后一条消息之后对方没发过消息（不改状态，确认后才改「发送中」）
    const rf = next.replyFollow;
    await patchRunState({ retry: null });
    await beginTask({
      ...makeTask(record, STAGE.FU_CHECK, { round: rf.count + 1, kind: 'replyfollow', prevStatus: record.状态, since: rf.lastOutAt, checkTexts: unique(await usedTexts(record.手机号)) }),
      anchor: rf.anchor,
    });
    return;
  }

  if (next.kind === 'followup') {
    // 跟进：先实时读聊天记录确认对方没回复，再发（不改状态，确认后才改「发送中」）
    const since = [record.上次发送时间, record.发送时间].map(parseDateTime).find((t) => !Number.isNaN(t)) ?? 0;
    const checkTexts = unique([record.已发内容, ...(await usedTexts(record.手机号)), ...allOpenerTexts(record, settings, await getLibrary(settings))]);
    await patchRunState({ retry: null });
    await beginTask(
      makeTask(record, STAGE.FU_CHECK, { round: sentRounds(record) + 1, kind: 'followup', prevStatus: STATUS.FOLLOW_UP, since, checkTexts }),
    );
    return;
  }

  const retry = next.kind === 'retry' ? next.retry : null;
  const choice = retry?.text ? { text: retry.text, id: retry.templateId || '' } : chooseOpener(record, settings, await getLibrary(settings));
  if (choice.noScripts) {
    await stopInner(`${choice.error}。`);
    return;
  }
  if (choice.error || !choice.text) {
    // 这一条不能发（例如话术用了品牌变量但品牌没配置）：标记失败，继续下一条
    const why = choice.error || '开场白替换变量后是空的';
    log.step('话术不能用，这一条不发送', { phone: record.手机号, level: 'warn', result: why });
    await safeUpdateRecord(record.id, { 状态: STATUS.FAILED, 失败原因: why });
    await patchRunState((s) => ({ retry: null, recent: withRecent(s.recent, record, '失败', why) }));
    await waitUntil(Date.now() + DELAY.short, 'short');
    return;
  }
  const text = choice.text;
  if (record.状态 !== STATUS.SENDING) await ds.updateRecord(record.id, { 状态: STATUS.SENDING });
  await patchRunState({ retry: null });
  await beginTask({
    ...makeTask(record, STAGE.OPENING, {
      text,
      templateId: choice.id || '',
      retries: retry?.retries ?? 0,
      round: retry?.round || 1,
      kind: retry?.kind || 'new',
      prevStatus: retry?.prevStatus || STATUS.PENDING,
    }),
    ...(retry?.anchor != null ? { anchor: retry.anchor } : {}),
  });
}

// ---------- 结果处理 ----------

/** 停留提醒发出：恢复原来的状态，提醒次数 +1，写日志。 */
async function markNudgeSent(task, text, how) {
  const sentText = text || task.text;
  const now = Date.now();
  log.step(how === 'checked' ? '核对确认停留提醒已发送' : '已发送停留提醒', { phone: task.phone, result: `第 ${task.round} 次，驱动 ${task.driver || 'dom'}` });
  await scheduler.clearWatchdog();
  const record = await findRecord(task.recordId);
  await safeUpdateRecord(task.recordId, { 状态: task.prevStatus || STATUS.REPLIED, 失败原因: '' });
  const stage = String(record?.合作阶段 ?? '').trim();
  await patchCoopState((s) => {
    const st = s.stageSince[task.phone];
    if (!st) return {};
    return { stageSince: { ...s.stageSince, [task.phone]: { ...st, nudges: (st.nudges || 0) + 1, lastNudgeAt: now, nextTryAt: 0 } } };
  });
  await rememberText(task.phone, sentText);
  await noteOutgoing(task.phone, now);
  await logEvent({ type: EVENT.NUDGE, phone: task.phone, at: now, round: task.round, templateId: task.templateId || '', stage, driver: task.driver || DRIVER.DOM });
  await addAction({ kind: 'nudge', phone: task.phone, name: task.name || task.phone, label: `「${stage}」停留提醒第 ${task.round} 次（${task.templateId || '话术'}）` });
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    today: { date: todayKey(), count: s.today.count + 1 },
    batchCount: s.batchCount + 1,
    consecutiveFailures: 0,
    recent: withRecent(s.recent, task, `已发送停留提醒（第 ${task.round} 次）`),
    message: `已给 ${label(task)} 发送「${stage}」停留提醒。`,
  }));
}

/** 停留提醒没发出：恢复原来的状态，1 小时后再试。countAsSent：可能已经发出，算作发过（宁可少发）。 */
async function nudgeFailed(task, reason, { countAsSent = false } = {}) {
  log.step('停留提醒没发出', { phone: task.phone, level: 'warn', result: reason });
  await scheduler.clearWatchdog();
  await safeUpdateRecord(task.recordId, { 状态: task.prevStatus || STATUS.REPLIED });
  if (countAsSent) {
    await patchCoopState((s) => (s.stageSince[task.phone] ? { stageSince: { ...s.stageSince, [task.phone]: { ...s.stageSince[task.phone], nudges: (s.stageSince[task.phone].nudges || 0) + 1, lastNudgeAt: Date.now() } } } : {}));
  } else {
    await postponeNudge(task.phone);
  }
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    consecutiveFailures: s.consecutiveFailures + 1,
    recent: withRecent(s.recent, task, '停留提醒没发出', reason),
    message: `${label(task)}：停留提醒没发出（${reason}）${countAsSent ? '，可能已经发出，算作发过，不会重发。' : '，1 小时后再试。'}`,
  }));
}

/** 回复后跟进次数 +1（anchor 不同说明达人后来又发过消息，从 1 开始；任务里没有 anchor 时沿用原来的）。 */
function countReplyFollow(rf, anchor, now) {
  const a = anchor ?? rf.anchor ?? 0;
  return { anchor: a, count: (rf.anchor === a ? Number(rf.count) || 0 : 0) + 1, lastAt: now, nextTryAt: 0, notified: false };
}

/** 回复后跟进发出：恢复原来的状态，次数 +1，写日志。 */
async function markReplyFollowSent(task, text, how) {
  const sentText = text || task.text;
  const now = Date.now();
  log.step(how === 'checked' ? '核对确认回复后跟进已发送' : '已发送回复后跟进', { phone: task.phone, result: `第 ${task.round} 次，驱动 ${task.driver || 'dom'}` });
  await scheduler.clearWatchdog();
  await safeUpdateRecord(task.recordId, { 状态: task.prevStatus || STATUS.REPLIED, 失败原因: '', 上次发送时间: fmt(now) });
  await patchReplyFollow(task.phone, (rf) => countReplyFollow(rf, task.anchor, now));
  await rememberText(task.phone, sentText);
  await noteOutgoing(task.phone, now);
  await logEvent({ type: EVENT.REPLY_FOLLOW, phone: task.phone, at: now, round: task.round, templateId: task.templateId || '', driver: task.driver || DRIVER.DOM });
  await addAction({ kind: 'replyfollow', phone: task.phone, name: task.name || task.phone, label: `回复后第 ${task.round} 次跟进（${task.templateId || '话术'}）` });
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    today: { date: todayKey(), count: s.today.count + 1 },
    batchCount: s.batchCount + 1,
    consecutiveFailures: 0,
    recent: withRecent(s.recent, task, `已发送回复后跟进（第 ${task.round} 次）`),
    message: `已给 ${label(task)} 发送回复后第 ${task.round} 次跟进。`,
  }));
}

/** 回复后跟进没发出：恢复原来的状态，1 小时后再试。countAsSent：可能已经发出，算作发过（宁可少发）。 */
async function replyFollowFailed(task, reason, { countAsSent = false } = {}) {
  log.step('回复后跟进没发出', { phone: task.phone, level: 'warn', result: reason });
  await scheduler.clearWatchdog();
  if (task.stage !== STAGE.FU_CHECK) await safeUpdateRecord(task.recordId, { 状态: task.prevStatus || STATUS.REPLIED });
  if (countAsSent) {
    const now = Date.now();
    await patchReplyFollow(task.phone, (rf) => countReplyFollow(rf, task.anchor, now));
    await noteOutgoing(task.phone, now);
  } else {
    await postponeReplyFollow(task.phone, task.anchor);
  }
  await notifyCancel(task.tabId);
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    consecutiveFailures: s.consecutiveFailures + (task.stage === STAGE.FU_CHECK ? 0 : 1),
    recent: withRecent(s.recent, task, '回复后跟进没发出', reason),
    message: `${label(task)}：回复后跟进没发出（${reason}）${countAsSent ? '，可能已经发出，算作发过，不会重发。' : '，1 小时后再试。'}`,
  }));
}

async function markSent(task, text, how) {
  if (task.kind === 'nudge') return markNudgeSent(task, text, how);
  if (task.kind === 'replyfollow') return markReplyFollowSent(task, text, how);
  const round = task.round || 1;
  log.step(how === 'checked' ? '核对确认已发送' : '已发送', { phone: task.phone, result: `第 ${round} 轮，驱动 ${task.driver || 'dom'}` });
  await scheduler.clearWatchdog();
  const sentText = text || task.text;
  const settings = await getSettings();
  const total = totalRounds(settings);
  const now = Date.now();
  const nextAt = total > 1 ? nextFollowUpAt(settings, round, now) : null;
  const status = total <= 1 ? STATUS.SENT : nextAt === null ? STATUS.ENDED_NO_REPLY : STATUS.FOLLOW_UP;
  const fields = {
    状态: status,
    已发内容: sentText,
    失败原因: '',
    跟进轮次: String(round),
    上次发送时间: fmt(now),
    下次跟进时间: nextAt === null ? '' : fmt(nextAt),
  };
  if (round === 1) {
    fields.发送时间 = fmt(now);
    // 合作阶段还没填的，第一次发出后记为设置里的「第一次发出后的阶段」（默认已建联）
    const before = await findRecord(task.recordId);
    const first = coopOptions(settings).first;
    if (first && before && !String(before.合作阶段 ?? '').trim()) fields.合作阶段 = first;
  }
  let updated = null;
  try {
    updated = await ds.updateRecord(task.recordId, fields);
  } catch (err) {
    log.warn('更新记录失败（可能已被删除）：', task.recordId, err.message);
  }
  // 飞书表格缺少跟进所需的列时，写不进「下次跟进时间」：不安排跟进，避免反复发送
  if (status === STATUS.FOLLOW_UP && updated?.skippedColumns?.some((c) => FOLLOW_UP_COLUMNS.includes(c))) {
    await safeUpdateRecord(task.recordId, { 状态: STATUS.SENT });
    log.step('表格缺少跟进所需的列（跟进轮次、上次发送时间、下次跟进时间），这位客户不会被自动跟进', { phone: task.phone, level: 'warn' });
  }
  await rememberText(task.phone, sentText);
  await noteOutgoing(task.phone, now);
  // 发送日志：新建联 / 跟进、轮次、话术 ID、驱动
  const rec = updated || (await findRecord(task.recordId)) || { 手机号: task.phone, 客户名: task.name };
  await logEvent({
    type: round > 1 ? EVENT.FOLLOW_SEND : EVENT.NEW_SEND,
    phone: task.phone,
    at: now,
    round,
    templateId: task.templateId || findScriptId(await getLibrary(settings), rec, sentText, settings),
    driver: task.driver || DRIVER.DOM,
  });
  const label2 = round > 1 ? `已发送第 ${round} 轮` : '已发送';
  await patchRunState((s) => ({
    current: null,
    pendingChecks: withoutKey(s.pendingChecks, task.recordId),
    today: { date: todayKey(), count: s.today.count + 1 },
    session: { ...s.session, count: s.session.count + (task.kind === 'followup' ? 0 : 1) },
    batchCount: s.batchCount + 1,
    consecutiveFailures: 0,
    recent: withRecent(s.recent, task, how === 'checked' ? `${label2}（核对确认）` : label2),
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
  if (task.stage === STAGE.FU_CHECK && task.kind === 'replyfollow') {
    await replyFollowFailed(task, reason);
    await scheduleAfter('short');
    return;
  }
  if (task.stage === STAGE.FU_CHECK) {
    if (reason === REASON.NOT_REGISTERED) {
      await markFailed(task, reason);
      await scheduleAfter('failed');
      return;
    }
    await postponeFollowUp(task, reason);
    return;
  }
  if (possiblySent) {
    if (task.retries >= MAX_RETRIES && task.kind === 'nudge') {
      await nudgeFailed(task, reason, { countAsSent: true });
      await scheduleAfter('failed');
      return;
    }
    if (task.retries >= MAX_RETRIES && task.kind === 'replyfollow') {
      await replyFollowFailed(task, reason, { countAsSent: true });
      await scheduleAfter('failed');
      return;
    }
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
      retry: {
        recordId: task.recordId,
        retries: task.retries + 1,
        text: task.text,
        templateId: task.templateId || '',
        stage: task.stage,
        round: task.round || 1,
        kind: task.kind || 'new',
        prevStatus: task.prevStatus || STATUS.PENDING,
        ...(task.anchor != null ? { anchor: task.anchor } : {}),
      },
      recent: withRecent(s.recent, task, '重试', reason),
      message: `${label(task)}：${reason}，稍后自动重试 1 次。`,
    }));
    await scheduleAfter('retry');
    return;
  }
  if (task.kind === 'nudge') {
    await nudgeFailed(task, reason, { countAsSent: possiblySent });
    await scheduleAfter('failed');
    return;
  }
  if (task.kind === 'replyfollow') {
    await replyFollowFailed(task, reason, { countAsSent: possiblySent });
    await scheduleAfter('failed');
    return;
  }
  if (task.kind === 'followup' && reason !== REASON.NOT_REGISTERED) {
    // 跟进在发出之前就失败了（一定没发出）：恢复「待跟进」，1 小时后再试，不中断这位客户的跟进
    const at = Date.now() + FOLLOWUP_RETRY_MS;
    await safeUpdateRecord(task.recordId, { 状态: STATUS.FOLLOW_UP, 下次跟进时间: fmt(at), 失败原因: `第 ${task.round} 轮跟进没发出：${reason}` });
    await patchRunState((s) => ({
      current: null,
      consecutiveFailures: s.consecutiveFailures + 1,
      recent: withRecent(s.recent, task, '推迟跟进', reason),
      message: `${label(task)}：第 ${task.round} 轮跟进没发出（${reason}），1 小时后再试。`,
    }));
    await scheduleAfter('failed');
    return;
  }
  await markFailed(task, reason);
  await scheduleAfter('failed');
}

/** 跟进前读取聊天失败：不发送，1 小时后再试（不计入连续失败）。 */
async function postponeFollowUp(task, reason, what = '读取聊天记录失败') {
  const at = Date.now() + FOLLOWUP_RETRY_MS;
  log.step(`${what}，跟进推迟 1 小时`, { phone: task.phone, level: 'warn', result: reason });
  await notifyCancel(task.tabId);
  await safeUpdateRecord(task.recordId, { 下次跟进时间: fmt(at) });
  await patchRunState((s) => ({
    current: null,
    recent: withRecent(s.recent, task, '推迟跟进', `${what}：${reason}`),
    message: `${label(task)}：${what}（${reason}），这次不发送，1 小时后再试。`,
  }));
  await scheduleAfter('short');
}

/** 客户已经回复：写入最后客户消息；含拒绝词 → 已拒绝 + 黑名单，否则 → 已回复。不发送跟进。 */
async function applyReply(task, replies, settings) {
  const last = replies[replies.length - 1];
  const refusal = replies.map((m) => matchRefusal(m.text, settings.refusalKeywords)).find(Boolean) || '';
  const fields = {
    状态: refusal ? STATUS.REFUSED : STATUS.REPLIED,
    最后客户消息: lastMessageText(last),
    最后回复时间: fmt(Number.isFinite(last?.at) ? last.at : Date.now()),
    下次跟进时间: '',
  };
  if (refusal) fields.失败原因 = `对方回复了拒绝词「${refusal}」，已加入黑名单`;
  await safeUpdateRecord(task.recordId, fields);
  // 跟进前发现的回复：这位客户一定被插件联系过（同一天同一号码只记一次，和实时收到的不重复）
  await logEvent({ type: EVENT.REPLY, phone: task.phone, at: Number.isFinite(last?.at) ? last.at : Date.now(), contacted: true }, { oncePerDay: true });
  if (refusal) await addToBlacklist(task.phone, `回复了拒绝词「${refusal}」`);
  log.step(refusal ? '对方回复了拒绝词，标为已拒绝并加入黑名单' : '对方已回复，不再跟进', { phone: task.phone, result: refusal || `${replies.length} 条回复` });
  await patchRunState((s) => ({
    current: null,
    recent: withRecent(s.recent, task, refusal ? '已拒绝' : '已回复', refusal ? `拒绝词「${refusal}」` : '跟进前发现已回复，不再发送'),
    message: refusal ? `${label(task)} 回复了拒绝词，已标为「已拒绝」并加入黑名单。` : `${label(task)} 已经回复了，不再发送跟进。`,
  }));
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
    if (task.stage === STAGE.OPENING || task.stage === STAGE.CHECKING || task.stage === STAGE.FU_CHECK) {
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
    let sendText = task.text;
    let templateId = task.templateId || '';
    if (!sendText) {
      const settings = await getSettings();
      const choice = chooseOpener(record, settings, await getLibrary(settings));
      if (choice.error || !choice.text) {
        await stopInner(`${choice.error || '开场白替换变量后是空的'}。`);
        return {};
      }
      sendText = choice.text;
      templateId = choice.id || '';
    }
    await patchRunState((s) => ({ pendingChecks: withoutKey(s.pendingChecks, recordId) }));
    await beginTask({ ...task, stage: STAGE.OPENING, text: sendText, templateId, attempts: 1, tabId });
    return {};
  });
}

/** 跟进前的确认结果：对方是否在上次发送之后回复过。 */
export function onContentFollowupChecked(tabId, { recordId, ok, replied, replies = [], reason, fatal, ...extra }) {
  return serial(async () => {
    const state = await getRunState();
    const task = currentFor(state, recordId, [STAGE.FU_CHECK]);
    if (!task) return {};
    await noteDriver(task, { type: 'content:checked', ok, reason, ...extra });
    log.step('跟进前确认结果', { phone: task.phone, result: !ok ? `读取失败：${reason || '未知原因'}` : replied ? `已回复（${replies.length} 条）` : '没有回复' });
    if (!ok) {
      if (fatal) await stopInner(`${reason}。已停止。`);
      else await handleFailure(task, reason || '读取聊天记录失败');
      return {};
    }
    const settings = await getSettings();
    const record = await findRecord(recordId);
    if (task.kind === 'replyfollow') {
      await replyFollowChecked(task, record, { replied, replies, settings, tabId });
      return {};
    }
    if (!record || record.状态 !== STATUS.FOLLOW_UP || isFollowUpStopped(record, settings)) {
      // 期间被手动改了状态、阶段（停止跟进的阶段，默认已成交 / 已流失）或删除：不处理
      await patchRunState({ current: null });
      await scheduleAfter('skipped');
      return {};
    }
    if (replied) {
      await applyReply(task, replies, settings);
      await scheduleAfter('checked');
      return {};
    }
    const choice = chooseFollowUp(task.round, followUpCandidates(await getLibrary(settings), record, settings), await usedTexts(task.phone));
    if (choice.error && choice.error.includes('品牌')) {
      // 品牌没配置：不发，推迟 1 小时（配置好以后自动继续）
      await postponeFollowUp(task, choice.error, '跟进话术不能用');
      return {};
    }
    if (choice.error) {
      if (choice.error.includes('还没有填写')) {
        await stopInner(`${choice.error}，请填写后再开始。`);
        return {};
      }
      await safeUpdateRecord(recordId, { 状态: STATUS.ENDED_NO_REPLY, 下次跟进时间: '', 失败原因: choice.error });
      await patchRunState((s) => ({ current: null, recent: withRecent(s.recent, task, '已结束', choice.error) }));
      await scheduleAfter('skipped');
      return {};
    }
    await ds.updateRecord(recordId, { 状态: STATUS.SENDING });
    await beginTask({ ...task, stage: STAGE.OPENING, text: choice.text, templateId: choice.id || '', attempts: 1, tabId });
    return {};
  });
}

/** 回复后跟进前读完聊天记录：对方又发过消息 → 不发（记下消息时间，轮到我回复）；没有 → 选话术发送。调用方持有队列锁。 */
async function replyFollowChecked(task, record, { replied, replies, settings, tabId }) {
  if (!record || RF_SKIP_STATUS.includes(record.状态) || isFollowUpStopped(record, settings) || (await blacklistSet()).has(task.phone)) {
    await patchRunState({ current: null });
    await scheduleAfter('skipped');
    return;
  }
  if (replied) {
    const last = replies[replies.length - 1];
    const at = Number.isFinite(last?.at) && last.at > 0 ? last.at : Date.now();
    const refusal = replies.map((m) => matchRefusal(m.text, settings.refusalKeywords)).find(Boolean) || '';
    const fields = { 最后客户消息: lastMessageText(last), 最后回复时间: fmt(at) };
    if (refusal) Object.assign(fields, { 状态: STATUS.REFUSED, 下次跟进时间: '', 失败原因: `对方回复了拒绝词「${refusal}」，已加入黑名单` });
    await safeUpdateRecord(task.recordId, fields);
    if (refusal) await addToBlacklist(task.phone, `回复了拒绝词「${refusal}」`);
    await patchReplyFollow(task.phone, () => ({ seenIncomingAt: Math.max(at, task.since + 1) }));
    log.step('回复后跟进前发现对方发过消息，不发送', { phone: task.phone, result: refusal ? `拒绝词「${refusal}」` : `${replies.length} 条` });
    if (!refusal) await coop.notify(`rf-replied:${task.phone}`, `${task.name || task.phone} 发来过消息，等你回复`, `准备回复后跟进时发现对方发过消息：${lastMessageText(last)}`, { throttleMs: 3_600_000 });
    await patchRunState((s) => ({
      current: null,
      recent: withRecent(s.recent, task, refusal ? '已拒绝' : '已回复', refusal ? `拒绝词「${refusal}」` : '对方发过消息，等你回复，不发送回复后跟进'),
      message: refusal ? `${label(task)} 回复了拒绝词，已标为「已拒绝」并加入黑名单。` : `${label(task)} 发过消息了，不发送回复后跟进（等你回复）。`,
    }));
    await scheduleAfter('checked');
    return;
  }
  const lib = await getLibrary(settings);
  const own = scriptsFor(lib, PURPOSE.REPLY_FOLLOW, record).map((s) => ({ id: s.id, round: s.round, ...renderScript(s, record, settings) }));
  const choice = chooseReplyFollow(task.round, own, followUpCandidates(lib, record, settings), await usedTexts(task.phone), { reuse: settings.replyFollowUpReuse !== false });
  if (choice.error) {
    // 没有能用的话术（或都发过了、品牌没配置）：不发，一天后再看，并通知我
    await postponeReplyFollow(task.phone, task.anchor, 86_400_000);
    await coop.notify(`rf-none:${task.phone}`, `${task.name || task.phone}：回复后跟进没有可用的话术`, choice.error, { throttleMs: 86_400_000 });
    log.step('回复后跟进没有可用的话术', { phone: task.phone, level: 'warn', result: choice.error });
    await patchRunState((s) => ({ current: null, recent: withRecent(s.recent, task, '跳过', choice.error) }));
    await scheduleAfter('skipped');
    return;
  }
  await ds.updateRecord(task.recordId, { 状态: STATUS.SENDING });
  await beginTask({ ...task, stage: STAGE.OPENING, text: choice.text, templateId: choice.id || '', prevStatus: record.状态, attempts: 1, tabId });
}

/** 每 10 分钟检查一次：等待中有跟进到期（或比原计划更早到期，例如手动改回「待跟进」）时提前处理。 */
export function followUpCheck() {
  return serial(async () => {
    const state = await getRunState();
    if (state.phase !== PHASE.WAITING || !['followup', 'short'].includes(state.waitReason)) return;
    const settings = await getSettings();
    if (settings.followUpPaused) return;
    const now = Date.now();
    let earliest = Infinity;
    const records = await ds.listAll();
    for (const r of records) {
      if (r.状态 !== STATUS.FOLLOW_UP || isFollowUpStopped(r, settings)) continue;
      const at = parseDateTime(r.下次跟进时间);
      earliest = Math.min(earliest, Number.isNaN(at) ? now : at);
    }
    // 停留提醒也算（到期的、或比原计划更早到期的）
    const nudges = await dueNudges(records, settings, now);
    earliest = Math.min(earliest, nudges.due.length ? now : nudges.next);
    const rfs = await dueReplyFollows(records, settings, now);
    earliest = Math.min(earliest, rfs.due.length ? now : rfs.next);
    if (earliest <= now) {
      await patchRunState({ phase: PHASE.RUNNING, nextAt: 0, waitReason: '' });
      await advance();
    } else if (earliest < state.nextAt) {
      await waitUntil(earliest, 'followup', `下一条跟进在 ${fmt(earliest)}。`);
    }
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
