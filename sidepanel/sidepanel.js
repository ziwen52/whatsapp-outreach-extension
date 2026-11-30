// 侧边栏：待发送数量、今日已发、当前客户，以及「开始 / 跳过 / 停止」。
// 运行状态由后台队列维护，这里只通过消息读取和操作，并在状态变化时刷新。
import * as ds from '../datasource/index.js';
import { KEYS, onKeyChanged } from '../shared/storage.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
const $ = (id) => document.getElementById(id);

const STAGE_TEXT = {
  opening: '正在打开对话',
  waiting_send: '等你按回车发送',
};

async function call(type) {
  const res = await chrome.runtime.sendMessage({ type });
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

async function refreshCount() {
  try {
    const pending = await ds.listPending();
    $('pendingCount').textContent = String(pending.length);
  } catch (err) {
    log.error(err);
    $('pendingCount').textContent = '—';
  }
}

function renderState(state) {
  const running = state.mode === 'running';
  const task = state.current;
  $('modeBadge').textContent = running ? (task ? STAGE_TEXT[task.stage] || '运行中' : '运行中') : '空闲';
  $('modeBadge').classList.toggle('running', running);
  $('todayCount').textContent = String(state.today?.count ?? 0);
  $('currentCustomer').textContent = task ? `${task.name || '（无客户名）'}  ${task.phone}` : '—';
  $('currentText').hidden = !task;
  $('currentText').textContent = task?.text ?? '';
  $('message').textContent = state.message || '';
  $('btnStart').disabled = running;
  $('btnSkip').disabled = !task;
  $('btnStop').disabled = !running;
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
  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { type: 'wa:checkSelectors' });
  } catch {
    return add('WhatsApp 页面上还没有加载插件脚本，请刷新 WhatsApp 页面后再试。', 'bad');
  }
  if (!res?.ok) return add(`检查失败：${res?.error || '未知错误'}`, 'bad');
  for (const item of res.report) {
    if (item.found) {
      add(`✔ ${item.desc}：${item.selector}（${item.count} 个）`, 'ok');
    } else {
      const broken = !item.note.includes('正常') && !item.note.includes('需要先');
      add(`${broken ? '✘' : '·'} ${item.desc}：${item.note}`, broken ? 'bad' : 'na');
    }
  }
}

$('btnStart').addEventListener('click', () => runAction('run:start', $('btnStart')));
$('btnSkip').addEventListener('click', () => runAction('run:skip', $('btnSkip')));
$('btnStop').addEventListener('click', () => runAction('run:stop', $('btnStop')));
$('btnOpenData').addEventListener('click', () => openDataPage().catch((err) => log.error('打开数据表失败', err)));
$('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btnCheck').addEventListener('click', () => checkPage().catch((err) => log.error(err)));

ds.onChange(refreshCount);
onKeyChanged(KEYS.RUN_STATE, refreshState);
refreshCount();
refreshState();
