// 侧边栏：发送模式、今日/会话计数、队列剩余、下一条预计时间、当前客户、最近 10 条结果，
// 以及「开始 / 继续」「跳过」「停止」。运行状态由后台队列维护，这里只通过消息读取和操作。
import * as ds from '../datasource/index.js';
import { STATUS } from '../datasource/index.js';
import { KEYS, onKeyChanged, getSettings, saveSettings } from '../shared/storage.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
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
};

let lastState = null;
let lastSettings = null;
let lastAutoReply = null;

async function call(type) {
  const res = await chrome.runtime.sendMessage({ type });
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

// ---------- 设置相关 ----------

async function refreshSettings() {
  const s = await getSettings();
  lastSettings = s;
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

async function refreshCount() {
  try {
    const all = await ds.listAll();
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
  const rules = (s.replyRules || []).filter((r) => r.enabled).length;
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
  if (enabled && !(lastSettings?.replyRules || []).some((r) => r.enabled) && !lastSettings?.fallbackReplyEnabled) {
    e.target.checked = false;
    $('autoReplyInfo').textContent = '话术库还是空的，请先在设置里添加话术规则。';
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'autoreply:setEnabled', enabled });
    if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  } catch (err) {
    $('autoReplyInfo').textContent = `操作失败：${err.message}`;
  }
  await refreshSettings();
  await refreshAutoReply();
});

// ---------- 其他 ----------

/** 打开数据表；已经打开过就切换到那个标签页，避免开很多个。 */
async function openDataPage() {
  const url = chrome.runtime.getURL('data/data.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

/** 在 WhatsApp 页面上检查各元素的选择器是否还能找到。 */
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
  const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
  if (!tab) return add('没有打开 WhatsApp 网页版，请先打开 https://web.whatsapp.com', 'bad');
  const { sendDriver } = await getSettings();
  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { type: 'wa:checkSelectors', driver: sendDriver });
  } catch {
    return add('WhatsApp 页面上还没有加载插件脚本，请刷新 WhatsApp 页面后再试。', 'bad');
  }
  if (!res?.ok) return add(`检查失败：${res?.error || '未知错误'}`, 'bad');
  if (sendDriver === 'wajs') {
    const w = res.wajs;
    if (!w) add('wa-js：未加载（初始化失败，可能已自动切回 DOM）', 'bad');
    else {
      add(`wa-js ${w.version}：${w.ready ? '已就绪' : '未就绪'}，连接状态 ${w.streamMode || '未知'}`, w.ready ? 'ok' : 'bad');
      add(w.missing.length ? `✘ 缺少函数：${w.missing.join('、')}` : `✔ 所需函数齐全（WPP.chat ${w.chatKeys} 个、WPP.contact ${w.contactKeys} 个）`, w.missing.length ? 'bad' : 'ok');
    }
    add('以下是 DOM 驱动的页面元素（wa-js 发送不依赖它们）：', 'na');
  }
  for (const item of res.report) {
    if (item.found) {
      add(`✔ ${item.desc}：${item.selector}（${item.count} 个）`, 'ok');
    } else {
      const broken = !item.note.includes('正常') && !item.note.includes('需要先');
      add(`${broken ? '✘' : '·'} ${item.desc}：${item.note}`, broken ? 'bad' : 'na');
    }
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
$('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btnCheck').addEventListener('click', () => checkPage().catch((err) => log.error(err)));

ds.onChange(refreshCount);
onKeyChanged(KEYS.RUN_STATE, refreshState);
onKeyChanged(KEYS.SETTINGS, refreshSettings);
onKeyChanged(KEYS.AUTOREPLY_STATE, refreshAutoReply);
refreshAutoReply();
setInterval(renderNext, 1000);
refreshSettings();
refreshCount();
refreshState();
