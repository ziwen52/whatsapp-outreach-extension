// 侧边栏：发送模式、今日/会话计数、队列剩余、下一条预计时间、当前客户、最近 10 条结果，
// 以及「开始 / 继续」「跳过」「停止」。运行状态由后台队列维护，这里只通过消息读取和操作。
import * as ds from '../datasource/index.js';
import { STATUS, isFollowUpStopped } from '../datasource/index.js';
import { withTimeout } from '../content/drivers/common.js';
import { KEYS, onKeyChanged, getSettings, saveSettings } from '../shared/storage.js';
import { getLibrary, PURPOSE } from '../shared/scripts.js';
import { parseDateTime, sentRounds, totalRounds } from '../shared/followup.js';
import { createLogger, installGlobalErrorHandlers, getLogs, formatLogs, clearLogs, getAlert, clearAlert, formatTime } from '../shared/logger.js';

const log = createLogger('侧边栏');
installGlobalErrorHandlers('侧边栏');
const $ = (id) => document.getElementById(id);

const MODE_HINT = {
  manual: '人工确认：插件打开对话并填好内容，你检查后按回车发送。',
  batch: '批次半自动：自动点击发送，每发完一批暂停，等你点「继续」。',
  auto: '全自动：自动点击发送，按设置的间隔和批间休息持续发送。',
};
const STAGE_TEXT = {
  checking: '核对是否已发',
  opening: '正在打开对话',
  waiting_send: '等你按回车',
  sending: '正在自动发送',
};
const WAIT_TEXT = {
  interval: '间隔等待',
  batchRest: '批间休息',
  window: '不在发送时间段',
  retry: '稍后重试',
  short: '即将继续',
  followup: '等待下一条跟进',
  daily: '今日已达上限',
};

let lastState = null;
let lastSettings = null;
let lastAutoReply = null;
let lastLibrary = null; // 话术库

async function call(type) {
  const res = await withTimeout(chrome.runtime.sendMessage({ type }), 120_000, '后台 2 分钟没有响应');
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

// ---------- 设置相关 ----------

/** 打招呼语选择：随机或指定某一条。 */
function renderGreeting(s) {
  const sel = $('greetingSelect');
  // 话术库里启用的开场白（适用品牌 / 阶段在发送时再按每位达人筛选）
  const items = (lastLibrary?.items || []).filter((it) => it.purpose === PURPOSE.OPENER && it.enabled && it.text);
  const list = items.map((it) => it.text);
  sel.replaceChildren();
  if (!list.length) {
    sel.append(new Option('（还没有开场白，请在「话术管理」里添加）', ''));
    sel.disabled = true;
    $('greetingPreview').textContent = '';
    return;
  }
  sel.disabled = false;
  sel.append(new Option(`每次随机（共 ${list.length} 条）`, ''));
  items.forEach((it) => {
    const oneLine = (it.name || it.text).replace(/\s+/g, ' ');
    sel.append(new Option(`${it.id}：${oneLine.length > 24 ? `${oneLine.slice(0, 24)}…` : oneLine}`, it.id));
  });
  const index = items.findIndex((it) => it.id === s.greetingId);
  const valid = index >= 0;
  sel.value = valid ? items[index].id : '';
  $('greetingPreview').textContent = valid
    ? `${list[index]}\n（不适用于某位达人的品牌或阶段时改为随机；「话术模板」列有内容的记录仍用它自己的模板）`
    : '每条随机选一条发送（「话术模板」列有内容的记录用它自己的模板）。';
}

async function refreshSettings() {
  const s = await getSettings();
  lastLibrary = await getLibrary(s);
  const first = !lastSettings;
  lastSettings = s;
  if (first) refreshCount();
  renderGreeting(s);
  renderAutoReply();
  $('driverHint').textContent = s.sendDriver === 'wajs' ? '发送驱动：wa-js（试验）' : '发送驱动：DOM';
  for (const input of document.querySelectorAll('input[name="sendMode"]')) input.checked = input.value === s.sendMode;
  $('modeHint').textContent = MODE_HINT[s.sendMode] || '';
  $('dailyLimit').textContent = String(s.dailyLimit);
  $('sessionLimit').textContent = String(s.sessionLimit);
}

async function setMode(mode) {
  await saveSettings({ sendMode: mode });
  await refreshSettings();
}

function askAutoMode() {
  const dialog = $('autoDialog');
  $('autoConfirm').checked = false;
  $('autoOk').disabled = true;
  dialog.showModal();
}

// ---------- 运行状态 ----------

/** 自动跟进：今日待跟进数量、接下来 5 条、暂停开关。 */
function renderFollowUp(all) {
  const s = lastSettings;
  if (!s) return;
  const total = totalRounds(s);
  const paused = Boolean(s.followUpPaused);
  $('followUpSwitch').checked = !paused && total > 1;
  $('followUpSwitch').disabled = total <= 1;
  $('followUpState').textContent = total <= 1 ? '未启用（总轮数为 1）' : paused ? '已暂停' : '已开启';
  const now = Date.now();
  const endOfToday = new Date().setHours(23, 59, 59, 999);
  const list = all
    .filter((r) => r.状态 === STATUS.FOLLOW_UP && !isFollowUpStopped(r, s))
    .map((r) => {
      const at = parseDateTime(r.下次跟进时间);
      return { r, at: Number.isNaN(at) ? now : at };
    })
    .sort((a, b) => a.at - b.at);
  $('followUpToday').textContent = String(list.filter((x) => x.at <= endOfToday).length);
  const ul = $('followUpNext');
  ul.replaceChildren();
  for (const { r, at } of list.slice(0, 5)) {
    const li = document.createElement('li');
    const d = new Date(at);
    const sameDay = d.toDateString() === new Date().toDateString();
    const when = at <= now ? '已到期' : `${sameDay ? '' : `${d.getMonth() + 1}/${d.getDate()} `}${d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}`;
    li.textContent = `${when}  ${r.客户名 || r.手机号}  第 ${sentRounds(r) + 1} 轮`;
    li.className = at <= now ? 'ok' : 'skip';
    ul.append(li);
  }
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '暂无待跟进的客户';
    ul.append(li);
  }
}

async function refreshCount() {
  try {
    const all = await ds.listAll();
    renderFollowUp(all);
    const remaining = all.filter((r) => r.状态 === STATUS.PENDING || r.状态 === STATUS.SENDING).length;
    $('pendingCount').textContent = String(remaining);
  } catch (err) {
    log.error(err);
    $('pendingCount').textContent = '—';
  }
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${String(s).padStart(2, '0')} 秒`;
  return `${s} 秒`;
}

function renderNext() {
  const st = lastState;
  if (!st || st.phase !== 'waiting' || !st.nextAt) {
    $('nextAt').textContent = st?.phase === 'running' ? '处理中' : '—';
    return;
  }
  const at = new Date(st.nextAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  const clock = at.toLocaleTimeString('zh-CN', { hour12: false });
  $('nextAt').textContent = `${sameDay ? '' : '明天 '}${clock}（还有 ${formatCountdown(st.nextAt - Date.now())}）`;
}

function renderRecent(list) {
  const ul = $('recent');
  ul.replaceChildren();
  if (!list?.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '暂无';
    ul.append(li);
    return;
  }
  for (const item of list) {
    const li = document.createElement('li');
    const time = item.at.slice(11, 19);
    const who = item.name ? `${item.name} ${item.phone}` : item.phone;
    li.textContent = `${time}  ${item.result}  ${who}${item.reason ? `：${item.reason}` : ''}`;
    li.className = item.result.startsWith('已发送') ? 'ok' : item.result === '失败' ? 'bad' : 'skip';
    ul.append(li);
  }
}

function renderState(state) {
  lastState = state;
  renderAutoReply();
  $('blockedBanner').hidden = !state.blocked;
  $('blockedText').textContent = state.blocked
    ? `${state.blocked.at} 检测到连接状态 ${state.blocked.mode}，WhatsApp 可能已封禁或限制此账号。请先在手机上确认账号状态。解除提示前不能开始发送。`
    : '';
  $('driverNotice').hidden = !state.driverNotice;
  $('driverNoticeText').textContent = state.driverNotice || '';
  const task = state.current;
  const badge = $('phaseBadge');
  badge.className = 'badge';
  if (state.phase === 'running') {
    badge.textContent = task ? STAGE_TEXT[task.stage] || '运行中' : '运行中';
    badge.classList.add('running');
  } else if (state.phase === 'waiting') {
    badge.textContent = WAIT_TEXT[state.waitReason] || '等待中';
    badge.classList.add('running');
  } else if (state.phase === 'paused') {
    badge.textContent = '已暂停';
    badge.classList.add('paused');
  } else {
    badge.textContent = '空闲';
  }

  $('todayCount').textContent = String(state.today?.count ?? 0);
  $('sessionCount').textContent = String(state.session?.count ?? 0);
  $('currentCustomer').textContent = task ? `${task.name || '（无客户名）'}  ${task.phone}` : '—';
  $('currentText').hidden = !task?.text;
  $('currentText').textContent = task?.text ?? '';
  $('message').textContent = state.message || '';
  renderRecent(state.recent);
  renderNext();

  const main = $('btnMain');
  main.textContent = state.phase === 'paused' ? '继续' : '开始';
  main.disabled = state.phase === 'running' || state.phase === 'waiting' || Boolean(state.blocked);
  $('btnSkip').disabled = !task || task.stage === 'sending';
  $('btnStop').disabled = state.phase === 'idle';
}

async function refreshState() {
  try {
    renderState(await call('run:getState'));
  } catch (err) {
    log.error(err);
  }
}

async function runAction(type, button) {
  button.disabled = true;
  try {
    renderState(await call(type));
  } catch (err) {
    $('message').textContent = `操作失败：${err.message}`;
    await refreshState();
  }
}

// ---------- 自动回复 ----------

function renderAutoReply() {
  const s = lastSettings;
  const ar = lastAutoReply;
  if (!s) return;
  const on = Boolean(s.autoReplyEnabled);
  const blocked = Boolean(lastState?.blocked);
  $('autoReplySwitch').checked = on && !blocked;
  $('autoReplySwitch').disabled = blocked;
  $('autoReplyState').textContent = blocked ? '已停止（账号异常）' : on ? '已开启' : '已关闭';
  const rules = (lastLibrary?.items || []).filter((r) => r.purpose === PURPOSE.AUTOREPLY && r.enabled).length;
  const hourCount = ar?.sentLog?.filter((t) => t > Date.now() - 3600_000).length ?? 0;
  const pending = ar?.pending?.length ?? 0;
  $('autoReplyInfo').textContent =
    `启用规则 ${rules} 条${s.fallbackReplyEnabled ? ' + 兜底话术' : ''} · 近一小时 ${hourCount} / ${s.autoReplyHourlyLimit} 条` +
    (pending ? ` · 待回复 ${pending} 条` : '') +
    (s.autoReplyOnlyKnown ? ' · 仅回复数据表里的号码' : '');
  const dom = s.sendDriver !== 'wajs';
  $('domReplyHint').hidden = !(on && dom);
  $('domReplyHint').textContent =
    `当前是 DOM 驱动：只能识别和回复当前打开的对话${ar?.domUnread ? `（聊天列表还有 ${ar.domUnread} 个未读对话）` : ''}。建议在设置里切到 wa-js 驱动，才能收到所有对话的新消息。`;
  const ul = $('autoReplyRecent');
  ul.replaceChildren();
  for (const item of (ar?.recent || []).slice(0, 5)) {
    const li = document.createElement('li');
    li.textContent = `${item.at.slice(11, 19)}  ${item.result}  ${item.name ? `${item.name} ` : ''}${item.phone}${item.detail ? `：${item.detail}` : ''}`;
    li.className = item.result === '已自动回复' ? 'ok' : item.result === '回复失败' ? 'bad' : 'skip';
    ul.append(li);
  }
}

async function refreshAutoReply() {
  try {
    lastAutoReply = await call('autoreply:getState');
    renderAutoReply();
  } catch (err) {
    log.error(err);
  }
}

$('autoReplySwitch').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  if (enabled && !(lastLibrary?.items || []).some((r) => r.purpose === PURPOSE.AUTOREPLY && r.enabled) && !lastSettings?.fallbackReplyEnabled) {
    e.target.checked = false;
    $('autoReplyInfo').textContent = '还没有启用的自动回复话术，请先在「话术管理」里添加（用途选「自动回复」）。';
    return;
  }
  try {
    const res = await withTimeout(chrome.runtime.sendMessage({ type: 'autoreply:setEnabled', enabled }), 60_000, '后台没有响应');
    if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  } catch (err) {
    $('autoReplyInfo').textContent = `操作失败：${err.message}`;
  }
  await refreshSettings();
  await refreshAutoReply();
});

// ---------- 其他 ----------

/** 打开数据表；已经打开过就切换到那个标签页，避免开很多个。 */
function openDataPage() {
  return openPage('data/data.html');
}

/** 打开插件的某个页面；已经打开的切过去。 */
async function openPage(path) {
  const url = chrome.runtime.getURL(path);
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

/** 页面自检：逐项检查页面元素（checkSelectors）；wa-js 驱动时再逐项检查用到的 WPP 函数。 */
async function checkPage() {
  const list = $('checkReport');
  list.hidden = false;
  list.replaceChildren();
  const add = (text, cls) => {
    const li = document.createElement('li');
    li.textContent = text;
    li.className = cls;
    list.append(li);
  };
  add(`页面自检（${formatTime()}）`, 'head');
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (!tab) return add('没有打开 WhatsApp 网页版，请先打开 https://web.whatsapp.com', 'bad');
  const { sendDriver } = await getSettings();
  let res;
  try {
    res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:checkSelectors', driver: sendDriver }), 90_000, '页面 90 秒没有响应');
  } catch {
    return add('WhatsApp 页面上还没有加载插件脚本，请刷新 WhatsApp 页面后再试。', 'bad');
  }
  if (!res?.ok) return add(`检查失败：${res?.error || '未知错误'}`, 'bad');
  let problems = 0;
  if (sendDriver === 'wajs') {
    add('wa-js 驱动', 'head');
    const w = res.wajs;
    if (!w) {
      problems += 1;
      add('✘ wa-js 未加载（初始化失败，可能已自动切回 DOM，详见日志）', 'bad');
    } else {
      add(`${w.ready ? '✔' : '✘'} wa-js ${w.version}：${w.ready ? '已就绪' : '未就绪'}，连接状态 ${w.streamMode || '未知'}`, w.ready ? 'ok' : 'bad');
      if (!w.ready) problems += 1;
      for (const f of w.functions || []) {
        if (!f.ok && !f.optional) problems += 1;
        add(`${f.ok ? '✔' : f.optional ? '·' : '✘'} ${f.name}${f.ok ? '' : f.optional ? '：没有（可选，@lid 对话查不到号码）' : '：没有找到'}`, f.ok ? 'ok' : f.optional ? 'na' : 'bad');
      }
    }
  }
  add(sendDriver === 'wajs' ? '页面元素（DOM 驱动用；wa-js 发送不依赖它们）' : '页面元素', 'head');
  for (const item of res.report) {
    if (item.found) {
      add(`✔ 找到 ${item.desc}：${item.selector}（${item.count} 个）`, 'ok');
    } else {
      const broken = !item.note.includes('正常') && !item.note.includes('需要先');
      if (broken && sendDriver !== 'wajs') problems += 1;
      add(`${broken ? '✘ 没找到' : '· 未出现'} ${item.desc}：${item.note}`, broken ? 'bad' : 'na');
    }
  }
  const dg = res.diagnosis;
  if (dg) {
    add('消息区域结构（只含标记名称，不含消息内容，数字已打码）', 'head');
    if (!dg.chatOpen) {
      add('· 没有打开对话。请打开一个有你发出的消息、也有对方消息的对话后再自检。', 'na');
    } else {
      add(`行（role=row）：${dg.rows} 个；带 data-id 的元素：${dg.dataIdCount} 个`, 'na');
      add(`data-id 格式：${dg.dataIdShapes.join(' | ') || '（没有）'}`, 'na');
      add(`图标 data-icon：${dg.icons.join('、') || '（没有）'}`, 'na');
      add(`图标说明 aria-label：${dg.iconLabels.join('、') || '（没有）'}`, 'na');
      add(`data-testid：${dg.testIds.join('、') || '（没有）'}`, 'na');
      add(`相关 class：${dg.classHints.join('、') || '（没有）'}`, 'na');
      add(`对勾到消息行的路径：${dg.ackPath.length ? dg.ackPath.join(' ← ') : '（没找到对勾图标）'}`, 'na');
    }
  }
  add(problems ? `发现 ${problems} 个问题，请把这份结果截图或导出日志发给开发者。` : '自检通过。', problems ? 'bad' : 'ok');
  log.step('页面自检', { level: problems ? 'warn' : 'info', result: problems ? `发现 ${problems} 个问题` : '通过' });
  if (dg?.chatOpen) {
    log.step('消息区域结构', {
      result: `行 ${dg.rows}；data-id ${dg.dataIdCount} 个：${dg.dataIdShapes.join(' | ')}；图标：${dg.icons.join('、')}；aria：${dg.iconLabels.join('、')}；testid：${dg.testIds.join('、')}；class：${dg.classHints.join('、')}；对勾路径：${dg.ackPath.join(' ← ')}`,
    });
  }
}

// ---------- 日志与错误提示 ----------

async function exportLogs() {
  const entries = await getLogs();
  const blob = new Blob(['\ufeff' + formatLogs(entries)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `建联助手日志-${formatTime().replace(/[-: ]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  $('logInfo').textContent = `已导出 ${entries.length} 条日志。`;
}

async function refreshAlert() {
  const alert = await getAlert();
  $('errorAlert').hidden = !alert;
  if (alert) {
    $('errorAlertText').textContent = `${alert.at} [${alert.scope}] ${alert.message}${alert.count > 1 ? `（共 ${alert.count} 个错误，详见日志）` : ''}`;
  }
}

// ---------- 事件 ----------

for (const input of document.querySelectorAll('input[name="sendMode"]')) {
  input.addEventListener('change', async () => {
    if (input.value === 'auto') {
      await refreshSettings(); // 先恢复原来的选中状态，确认后再切换
      askAutoMode();
    } else {
      await setMode(input.value);
    }
  });
}
$('followUpSwitch').addEventListener('change', async (e) => {
  await saveSettings({ followUpPaused: !e.target.checked });
  log.step(e.target.checked ? '恢复所有跟进' : '暂停所有跟进');
  await refreshSettings();
  await refreshCount();
});
$('greetingSelect').addEventListener('change', async (e) => {
  await saveSettings({ greetingId: e.target.value });
  log.step('选择打招呼语', { result: e.target.value || '每次随机' });
});
$('autoConfirm').addEventListener('change', (e) => ($('autoOk').disabled = !e.target.checked));
$('autoCancel').addEventListener('click', () => $('autoDialog').close());
$('autoOk').addEventListener('click', async () => {
  if (!$('autoConfirm').checked) return;
  $('autoDialog').close();
  await setMode('auto');
});

$('btnMain').addEventListener('click', () => runAction(lastState?.phase === 'paused' ? 'run:resume' : 'run:start', $('btnMain')));
$('btnSkip').addEventListener('click', () => runAction('run:skip', $('btnSkip')));
$('btnStop').addEventListener('click', () => runAction('run:stop', $('btnStop')));
$('btnClearBlock').addEventListener('click', () => {
  if (confirm('确认账号已经恢复正常了吗？解除后可以重新开始发送。')) runAction('run:clearBlock', $('btnClearBlock'));
});
$('btnDismissNotice').addEventListener('click', () => runAction('run:dismissNotice', $('btnDismissNotice')));
$('btnOpenData').addEventListener('click', () => openDataPage().catch((err) => log.error('打开数据表失败', err)));
$('btnOpenScripts').addEventListener('click', () => openPage('scripts/scripts.html').catch((err) => log.error('打开话术管理失败', err)));
$('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btnCheck').addEventListener('click', () =>
  checkPage().catch((err) => {
    log.error('页面自检出错', err);
    $('checkReport').hidden = false;
    $('checkReport').textContent = `自检出错：${err.message}`;
  }),
);
$('btnExportLogs').addEventListener('click', () => exportLogs().catch((err) => log.error('导出日志失败', err)));
$('btnAlertExport').addEventListener('click', () => exportLogs().catch((err) => log.error('导出日志失败', err)));
$('btnAlertDismiss').addEventListener('click', () => clearAlert());
$('btnClearLogs').addEventListener('click', async () => {
  if (!confirm('确定清空全部日志吗？清空后不能恢复。')) return;
  await clearLogs();
  await clearAlert();
  $('logInfo').textContent = '日志已清空。';
});

ds.onChange(refreshCount);
onKeyChanged(KEYS.RUN_STATE, refreshState);
onKeyChanged(KEYS.SETTINGS, refreshSettings);
onKeyChanged(KEYS.SCRIPTS, refreshSettings);
onKeyChanged(KEYS.AUTOREPLY_STATE, refreshAutoReply);
onKeyChanged(KEYS.ALERT, refreshAlert);
refreshAlert();
refreshAutoReply();
setInterval(renderNext, 1000);
refreshSettings();
refreshCount();
refreshState();
