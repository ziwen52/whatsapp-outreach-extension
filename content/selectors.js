// WhatsApp Web 页面元素选择器 —— 所有元素定位只写在本文件。
// 规则：
// - 优先使用 id、aria-label、data-testid、data-icon、data-id、role、contenteditable 等属性，不依赖混淆过的 class 名。
//   （selectable-text / copyable-text / message-out 是 WhatsApp 多年未变的语义类名，只作为备选。）
// - 每个元素准备多个备选选择器，按顺序尝试，命中第一个即用。
// - within：该元素要在另一个元素内部查找（例如消息里的文字、弹窗里的按钮）。
// - textPattern：命中的元素文字还必须匹配这个正则（用于区分不同弹窗）。
// - 备选选择器也可以写成 { css, filter }：filter(el) 返回 true 才算命中（用于按页面布局判断，例如消息是谁发的）。
// - situational：只在特定情况下出现（例如号码无效弹窗），自检时找不到属于正常。
// WhatsApp 改版导致失效时，只需修改这里，然后用侧边栏的「检查页面元素」确认。

export const SELECTORS = {
  appReady: {
    desc: '聊天列表（页面已加载完成）',
    candidates: ['#pane-side', '#side', '[data-testid="chat-list"]', 'div[aria-label="Chat list"]', 'div[aria-label="对话列表"]'],
  },
  loginQr: {
    desc: '登录二维码（未登录）',
    situational: true,
    candidates: ['canvas[aria-label*="QR"]', 'canvas[aria-label*="二维码"]', 'div[data-ref] canvas', '[data-testid="qrcode"]'],
  },
  chatPanel: {
    desc: '聊天主面板（已打开对话）',
    candidates: ['#main', '[data-testid="conversation-panel-wrapper"]', '[data-testid="conversation-panel-body"]'],
  },
  composeBox: {
    desc: '对话输入框',
    candidates: [
      '#main footer div[contenteditable="true"][role="textbox"]',
      '#main footer div[contenteditable="true"]',
      'div[contenteditable="true"][data-tab="10"]',
      '[data-testid="conversation-compose-box-input"]',
    ],
  },
  sendButton: {
    desc: '发送按钮（输入框里有文字时才出现）',
    situational: true,
    candidates: [
      '#main footer button[aria-label="Send"]',
      '#main footer button[aria-label="发送"]',
      '#main footer [data-testid="compose-btn-send"]',
      '#main footer [data-icon*="send"]',
    ],
  },
  invalidNumberDialog: {
    desc: '号码无效弹窗',
    situational: true,
    candidates: ['div[role="dialog"]', '[data-animate-modal-popup="true"]', '[data-testid="popup-contents"]'],
    // 只认「号码无效 / 不在 WhatsApp 上」这类完整说法，避免把其他带「无效」「不存在」字样的弹窗误认成号码无效
    textPattern:
      /(phone number|url).{0,40}invalid|invalid.{0,20}(phone|number)|isn.t on WhatsApp|not on WhatsApp|(电话)?号码.{0,8}无效|无效的.{0,4}(电话)?号码|不在 ?WhatsApp|未使用 ?WhatsApp|没有使用 ?WhatsApp|未注册 ?WhatsApp/i,
  },
  invalidNumberDialogOk: {
    desc: '号码无效弹窗的确定按钮',
    situational: true,
    within: 'invalidNumberDialog',
    candidates: ['[data-testid="popup-controls-ok"]', 'button', 'div[role="button"]'],
  },
  outgoingMessage: {
    desc: '自己发出的消息',
    situational: true,
    candidates: [
      '#main div[data-id^="true_"]',
      '#main div.message-out',
      // 新版（2026-12 起）：data-id 只剩消息编号，每条消息是 data-testid="conv-msg-编号"，
      // 自己 / 对方靠气泡尾巴 tail-out / tail-in 或气泡在右 / 左判断
      { css: '#main [data-testid^="conv-msg-"]', filter: (el) => messageSide(el) === 'out' },
      '#main [class*="message-out"]',
    ],
  },
  incomingMessage: {
    desc: '对方发来的消息',
    situational: true,
    candidates: [
      '#main div[data-id^="false_"]',
      '#main div.message-in',
      { css: '#main [data-testid^="conv-msg-"]', filter: (el) => messageSide(el) === 'in' },
      '#main [class*="message-in"]',
    ],
  },
  chatMessage: {
    desc: '聊天消息（双方）',
    situational: true,
    candidates: [
      '#main div[data-id^="true_"], #main div[data-id^="false_"]',
      '#main div.message-out, #main div.message-in',
      { css: '#main [data-testid^="conv-msg-"]', filter: (el) => messageSide(el) !== '' },
    ],
  },
  messageMeta: {
    desc: '消息时间',
    situational: true,
    within: 'chatMessage',
    candidates: ['[data-testid="msg-meta"]', '[data-pre-plain-text]'],
  },
  chatTitle: {
    desc: '对话标题（对方名字或号码）',
    candidates: [
      '#main header [data-testid="conversation-info-header-chat-title"]',
      '#main header span[dir="auto"][title]',
      '#main header span[dir="auto"]',
    ],
  },
  unreadBadge: {
    desc: '聊天列表的未读标记',
    situational: true,
    candidates: [
      '#pane-side span[aria-label*="unread message"]',
      '#pane-side span[aria-label*="未读"]',
      '#pane-side [data-testid="icon-unread-count"]',
    ],
  },
  messageText: {
    desc: '消息文字',
    situational: true,
    within: 'outgoingMessage', // 自检时在自己发出的消息里检查；代码里也用于对方消息
    candidates: ['[data-testid="selectable-text"]', 'span.selectable-text', '[data-pre-plain-text] span[dir]', '.copyable-text'],
  },
  messageAck: {
    desc: '消息已发出标记（对勾）',
    situational: true,
    within: 'outgoingMessage',
    candidates: [
      '[data-icon="msg-check"]',
      '[data-icon^="msg-dblcheck"]',
      '[data-icon*="check"]',
      '[data-testid="msg-check"]',
      '[data-testid^="msg-dblcheck"]',
      '[data-testid*="dblcheck"]',
      '[aria-label*="已读"]',
      '[aria-label*="已送达"]',
      '[aria-label*="已发送"]',
      '[aria-label*="Delivered"]',
      '[aria-label*=" Read "]',
      '[aria-label*=" Sent "]',
    ],
  },
  messagePending: {
    desc: '消息发送中标记（时钟）',
    situational: true,
    within: 'outgoingMessage',
    candidates: ['[data-icon="msg-time"]', '[data-icon*="time"]', '[data-icon*="clock"]', '[aria-label*="待发送"]', '[aria-label*="Pending"]'],
  },
};

function definition(key) {
  const def = SELECTORS[key];
  if (!def) throw new Error(`未定义的页面元素：${key}`);
  return def;
}

/**
 * 新版消息是自己发的（out）还是对方发的（in）：先看气泡尾巴 tail-out / tail-in（连着的几条只有第一条有尾巴），
 * 没有尾巴时看气泡在消息区的右半边（自己）还是左半边（对方）。系统消息等没有气泡的返回空。
 */
export function messageSide(el) {
  if (el.querySelector('[data-testid="tail-out"], [data-icon="tail-out"]')) return 'out';
  if (el.querySelector('[data-testid="tail-in"], [data-icon="tail-in"]')) return 'in';
  const bubble = el.querySelector('[data-testid="msg-container"]');
  if (!bubble) return '';
  const area = el.closest('[data-testid="conversation-panel-messages"]') || el.closest('#main');
  const b = bubble.getBoundingClientRect();
  const p = area?.getBoundingClientRect();
  if (!p || !b.width) return '';
  return (b.left + b.right) / 2 > (p.left + p.right) / 2 ? 'out' : 'in';
}

const cssOf = (c) => (typeof c === 'string' ? c : c.css);
const filterOf = (c) => (typeof c === 'string' ? null : c.filter);

function matches(def, candidate, el) {
  if (def.textPattern && !def.textPattern.test(el.textContent || '')) return false;
  const filter = filterOf(candidate);
  return !filter || filter(el);
}

/** 查找第一个匹配的元素；找不到返回 null。key 是 SELECTORS 的键。 */
export function query(key, root = document) {
  const def = definition(key);
  for (const c of def.candidates) {
    for (const el of root.querySelectorAll(cssOf(c))) {
      if (matches(def, c, el)) return el;
    }
  }
  return null;
}

/** 查找全部匹配元素：使用第一个有结果的备选选择器（保持文档顺序）。 */
export function queryAll(key, root = document) {
  const def = definition(key);
  for (const c of def.candidates) {
    const list = [...root.querySelectorAll(cssOf(c))].filter((el) => matches(def, c, el));
    if (list.length) return list;
  }
  return [];
}

/** 返回第一个能命中的备选选择器（自检用）。 */
function matchedCandidate(def, root) {
  for (const c of def.candidates) {
    const list = [...root.querySelectorAll(cssOf(c))].filter((el) => matches(def, c, el));
    if (list.length) return { css: cssOf(c) + (filterOf(c) ? '（按气泡位置）' : ''), count: list.length, last: list[list.length - 1] };
  }
  return null;
}

/** 打码：数字换成 #，只留结构，不含号码和内容。 */
function shape(text, max = 48) {
  return String(text ?? '')
    .replace(/\d/g, '#')
    .replace(/[A-Za-z0-9]{12,}/g, (m) => `${m.slice(0, 3)}…(${m.length})`)
    .slice(0, max);
}

function distinct(values, limit) {
  const out = [];
  for (const v of values) {
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 消息区域结构诊断（用于更新选择器）：只收集标记的名字和格式，**不读取任何消息内容**，数字一律打码。
 */
export function diagnoseMessages(root = document) {
  const main = root.querySelector('#main') || query('chatPanel', root);
  if (!main) return { chatOpen: false };
  const inChat = (el) => !el.closest('footer') && !el.closest('header');
  const all = [...main.querySelectorAll('*')].filter(inChat);
  const dataIds = all.map((el) => el.getAttribute('data-id')).filter(Boolean);
  const icons = all.map((el) => el.getAttribute('data-icon')).filter(Boolean);
  const testIds = all.map((el) => el.getAttribute('data-testid')).filter(Boolean);
  // 只取图标、按钮上的短 aria-label（不含数字），不取消息内容
  const iconLabels = all
    .filter((el) => el.hasAttribute('data-icon') || el.querySelector?.(':scope > [data-icon]'))
    .map((el) => el.getAttribute('aria-label'))
    .filter((t) => t && t.trim().length <= 20 && !/\d/.test(t));
  const classHints = all.flatMap((el) => [...(el.classList || [])].filter((c) => /message|msg|bubble|tail|out|in$/i.test(c)));
  const rows = main.querySelectorAll('[role="row"]').length;
  // 带对勾图标的元素往上数几层能到「行」，以及那一层的标记
  const ack = all.find((el) => /check/i.test(el.getAttribute('data-icon') || ''));
  const ackPath = [];
  for (let el = ack, i = 0; el && el !== main && i < 12; el = el.parentElement, i += 1) {
    const marks = [
      el.tagName.toLowerCase(),
      el.getAttribute('role') ? `role=${el.getAttribute('role')}` : '',
      el.hasAttribute('data-id') ? `data-id=${shape(el.getAttribute('data-id'), 24)}` : '',
      el.getAttribute('data-testid') ? `testid=${el.getAttribute('data-testid')}` : '',
      [...(el.classList || [])].filter((c) => /message|msg/i.test(c)).join('.'),
    ].filter(Boolean);
    ackPath.push(marks.join(' '));
  }
  return {
    chatOpen: true,
    rows,
    dataIdCount: dataIds.length,
    dataIdShapes: distinct(dataIds.map((s) => shape(s)), 6),
    icons: distinct(icons, 25),
    iconLabels: distinct(iconLabels, 10),
    testIds: distinct(testIds, 20),
    classHints: distinct(classHints, 15),
    ackPath,
  };
}

/**
 * 自检：逐项检查当前页面上各元素能否找到。
 * 返回 [{ key, desc, found, selector, count, note }]。
 */
export function checkSelectors(root = document) {
  const found = {};
  const report = [];
  for (const [key, def] of Object.entries(SELECTORS)) {
    let scope = root;
    if (def.within) {
      scope = found[def.within] || null;
      if (!scope) {
        report.push({ key, desc: def.desc, found: false, selector: null, count: 0, note: `需要先出现「${SELECTORS[def.within].desc}」才能检查` });
        continue;
      }
    }
    const hit = matchedCandidate(def, scope);
    if (hit) found[key] = hit.last;
    report.push({
      key,
      desc: def.desc,
      found: Boolean(hit),
      selector: hit?.css ?? null,
      count: hit?.count ?? 0,
      note: hit ? '' : def.situational ? '当前未出现（只在特定情况下显示，属正常）' : '找不到，可能需要更新选择器',
    });
  }
  return report;
}
