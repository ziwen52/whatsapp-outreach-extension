// 侧边栏的布局：顶部状态条（驱动和连接、AI 模式）、标签页（对话 / 待办 / 发送 / 报表）、可折叠的分组（状态记在 ui_collapsed）、
// 「待办」标签上的总数、底部「⋯」菜单和页面自检的弹出层。只管显示，不改业务数据。
import { KEYS, get, update, onKeyChanged, getSettings } from '../shared/storage.js';
import { aiModeOf, AI_MODE_LABEL } from '../shared/ai-reply.js';
import { getLogs, createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
const $ = (id) => document.getElementById(id);
const FOCUS_FRESH_MS = 60_000; // 点通知之后多久内打开侧边栏算「从通知进来」

// ---------- 标签页 ----------

const tabs = [...document.querySelectorAll('.tabs button')];
let current = 'tabChat';
let userChose = false; // 我点过标签后，不再自动切换（点通知除外）

export function showTab(id, { user = false } = {}) {
  if (user) userChose = true;
  current = id;
  for (const b of tabs) {
    b.classList.toggle('active', b.dataset.tab === id);
    b.setAttribute('aria-selected', String(b.dataset.tab === id));
    $(b.dataset.tab).hidden = b.dataset.tab !== id;
  }
  $('main').scrollTop = 0;
  document.dispatchEvent(new CustomEvent('wa-tab', { detail: id }));
}
for (const b of tabs) b.addEventListener('click', () => showTab(b.dataset.tab, { user: true }));

// 打开侧边栏时：打开着单聊就停在「对话」，否则去「待办」（contact.js 第一次读到当前对话后告诉这里）
document.addEventListener(
  'wa-chat-detected',
  (e) => {
    if (!userChose && current === 'tabChat' && !e.detail?.single) showTab('tabTodo');
  },
  { once: true },
);
// 点桌面通知进来：停在「对话」
async function checkFocus(v) {
  const f = v ?? (await get(KEYS.UI_FOCUS, null));
  if (f?.at && Date.now() - f.at < FOCUS_FRESH_MS) {
    userChose = true; // 不再因为「没打开单聊」切走（对话可能还在打开中）
    showTab('tabChat');
  }
}
onKeyChanged(KEYS.UI_FOCUS, (v) => checkFocus(v));

// ---------- 折叠 ----------

const folds = [...document.querySelectorAll('details[data-fold]')];
async function initFolds() {
  const saved = await get(KEYS.UI_COLLAPSED, {});
  for (const d of folds) {
    if (typeof saved?.[d.dataset.fold] === 'boolean') d.open = saved[d.dataset.fold];
    d.addEventListener('toggle', () => {
      update(KEYS.UI_COLLAPSED, {}, (s) => ({ value: { ...(s || {}), [d.dataset.fold]: d.open } })).catch((err) => log.warn('记住折叠状态失败', err.message));
    });
  }
}

// ---------- 待办总数 ----------

function renderTodo() {
  const groups = [...document.querySelectorAll('[data-todo]')];
  const visible = groups.filter((g) => !g.hidden);
  const total = visible.reduce((n, g) => n + (Number(g.dataset.n) || 0), 0);
  $('todoBadge').hidden = !total;
  $('todoBadge').textContent = total > 99 ? '99+' : String(total);
  $('todoEmpty').hidden = visible.length > 0;
}
document.addEventListener('wa-todo-changed', renderTodo);

// ---------- 状态条 ----------

let listenDismissed = 0; // 我关掉的那次「可能收不到新消息」提醒（出现新的提醒时再显示）

async function renderStatus() {
  const [settings, ar, waTabs] = await Promise.all([getSettings(), get(KEYS.AUTOREPLY_STATE, null), chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }).catch(() => [])]);
  const listen = ar?.listen || {};
  const wajs = settings.sendDriver === 'wajs';
  let text;
  let cls;
  if (!waTabs.length) [text, cls] = ['WhatsApp 未打开', 'off'];
  else if (!wajs) [text, cls] = ['DOM 驱动', 'warn'];
  else if (listen.startedAt && !listen.warning) [text, cls] = ['wa-js 已连接', 'ok'];
  else [text, cls] = ['wa-js 未就绪', 'warn'];
  $('connText').textContent = text;
  $('connStatus').className = `conn ${cls}`;
  $('connStatus').title = wajs ? '按新消息监听的状态判断；准确结果请在「⋯」里做页面自检' : 'DOM 驱动收不到达人的新消息，建议在设置里切到 wa-js';
  const mode = settings.aiEnabled ? AI_MODE_LABEL[aiModeOf(settings)] : '未开启';
  $('aiModeText').textContent = `AI：${mode}`;
  $('aiModeText').className = `ai-mode${settings.aiEnabled && aiModeOf(settings) !== 'off' ? ' on' : ''}`;
  $('listenWarn').hidden = !(wajs && listen.warning && listen.warning !== listenDismissed);
  $('btnListenDismiss').onclick = () => {
    listenDismissed = listen.warning;
    $('listenWarn').hidden = true;
  };
}
const refreshStatus = () => renderStatus().catch((err) => log.warn('显示状态条失败', err.message));

// ---------- 底部菜单、页面自检弹出层 ----------

const menu = $('moreMenu');
function setMenu(open) {
  menu.hidden = !open;
  $('btnMore').setAttribute('aria-expanded', String(open));
  if (open) {
    getLogs()
      .then((l) => {
        if (!$('logInfo').dataset.msg) $('logInfo').textContent = `共 ${l.length} 条日志`;
      })
      .catch(() => {});
  } else {
    delete $('logInfo').dataset.msg;
  }
}
$('btnMore').addEventListener('click', (e) => {
  e.stopPropagation();
  setMenu(menu.hidden);
});
document.addEventListener('click', (e) => {
  if (!menu.hidden && !menu.contains(e.target)) setMenu(false);
});
$('btnCheck').addEventListener('click', () => setMenu(false));
$('btnCheckClose').addEventListener('click', () => $('checkDialog').close());

// ---------- 启动 ----------

initFolds().catch((err) => log.warn('读取折叠状态失败', err.message));
checkFocus();
onKeyChanged(KEYS.SETTINGS, refreshStatus);
onKeyChanged(KEYS.AUTOREPLY_STATE, refreshStatus);
setInterval(refreshStatus, 10_000);
refreshStatus();
renderTodo();
