// DOM 驱动：通过页面元素操作 WhatsApp Web（/send 链接打开对话、点击发送按钮、读聊天记录）。
// 元素定位只通过 ../selectors.js。本文件在内容脚本里通过动态 import 加载；顶层不能访问 DOM。
//
// 驱动接口见 common.js。DOM 方式打开对话需要整页跳转，所以发送分两步：
//   1. 后台跳转到 /send?phone=..&text=..，页面加载后 waitForChatResult() 等对话打开并填好；
//   2. sendText()（自动模式）点击发送并确认；人工模式用 detectSent() 等用户按回车。
import { SELECTORS, query, queryAll, checkSelectors, diagnoseMessages } from '../selectors.js';
import {
  REASON,
  OPEN_TIMEOUT_MS,
  LOAD_TIMEOUT_MS,
  ACK_TIMEOUT_MS,
  APPEAR_TIMEOUT_MS,
  MANUAL_WAIT_MS,
  DriverError,
  sleep,
  buildSendUrl,
  normalizeText,
  matchesAnyText,
  repliesSince,
  isSystemMessage,
} from './common.js';
import { messageSide } from '../selectors.js';

export { checkSelectors, diagnoseMessages, REASON, APPEAR_TIMEOUT_MS, buildSendUrl, normalizeText };

export const name = 'dom';

/**
 * 等待元素出现。selector 可以是 SELECTORS 的键，也可以是 CSS 选择器。
 * 超时抛出带中文说明的错误。
 */
export async function waitFor(selector, timeout = 10_000, { root = document, signal, interval = 250 } = {}) {
  const isKey = Object.hasOwn(SELECTORS, selector);
  const desc = isKey ? SELECTORS[selector].desc : selector;
  const deadline = Date.now() + timeout;
  for (;;) {
    const el = isKey ? query(selector, root) : root.querySelector(selector);
    if (el) return el;
    if (Date.now() >= deadline) {
      throw new Error(`等待「${desc}」超时（${Math.round(timeout / 1000)} 秒内没有出现）`);
    }
    await sleep(interval, signal);
  }
}

/**
 * 跳转到 /send 链接打开对话。会刷新整个页面，当前脚本随之结束。
 * 调用前，调用方（后台队列）必须已把任务状态存进 storage；页面重新加载后由 content.js 接着执行。
 */
export function openChat(phone, text = '') {
  location.href = buildSendUrl(phone, text);
}

/** 读取元素里的文字：表情图片取 alt，换行和段落转成 \n。 */
export function readRichText(el) {
  if (!el) return '';
  let out = '';
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.nodeValue;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName;
        if (tag === 'IMG') out += child.getAttribute('alt') || '';
        else if (tag === 'BR') out += '\n';
        else {
          const block = tag === 'P' || tag === 'DIV';
          if (block && out && !out.endsWith('\n')) out += '\n';
          walk(child);
        }
      }
    }
  };
  walk(el);
  return out;
}

function composeHasText(box, text) {
  const want = normalizeText(text);
  return want !== '' && normalizeText(readRichText(box)).includes(want);
}

/** 备用方案：聚焦输入框，全选后用 execCommand('insertText') 写入（多行用 insertLineBreak 分隔）。 */
export function insertText(box, text) {
  box.focus();
  document.execCommand('selectAll', false);
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (i > 0) document.execCommand('insertLineBreak', false);
    if (line) document.execCommand('insertText', false, line);
  });
}

/** 消息的唯一标识：data-id（自己、上层或下层）或 data-testid="conv-msg-编号"，都没有时用元素本身。 */
function messageKey(el) {
  return (
    el.getAttribute('data-id') ||
    el.closest('[data-id]')?.getAttribute('data-id') ||
    el.querySelector('[data-id]')?.getAttribute('data-id') ||
    (el.getAttribute('data-testid') || '').replace(/^conv-msg-/, '') ||
    el
  );
}

// ---------- 当前打开的对话 ----------
// 新版 WhatsApp 的消息编号里不再带对方号码，所以记住「通过 /send 链接打开的是哪个号码」，
// 并记下当时的对话标题；标题变了（用户切到了别的对话）就不再认为是这个号码。
let currentChat = { phone: '', title: '' };

function chatTitleText() {
  return (query('chatTitle')?.textContent || '').trim();
}

/** 记下当前打开的对话属于哪个号码（打开对话成功后调用）。 */
export function setCurrentChat(phone) {
  currentChat = { phone: String(phone || ''), title: chatTitleText() };
}

/** 当前打开的对话的号码；不确定时返回空。 */
export function currentChatPhone() {
  if (!currentChat.phone || !query('composeBox')) return '';
  const title = chatTitleText();
  return !currentChat.title || title === currentChat.title ? currentChat.phone : '';
}

/**
 * 当前打开的对话：{ phone, name }。通过 /send 链接打开的知道号码；
 * 否则对话标题本身是号码（没存为联系人）时从标题取数字，取不到 phone 为空（侧边栏再按名字匹配）。
 */
export function getCurrentChat() {
  if (!query('composeBox')) return { phone: '', name: '' };
  const title = chatTitleText();
  const known = currentChatPhone();
  if (known) return { phone: known, name: title };
  const digits = title.replace(/[\s\-()+.]/g, '');
  return { phone: /^\d{7,15}$/.test(digits) ? digits : '', name: title };
}

/**
 * 记下当前对话里已有的「自己发出的消息」；同时记下聊天区里已经有几处 texts 的文字（按文字识别的兜底）。
 * 返回 Set（消息标识），附带属性 textBase。
 */
export function snapshotOutgoing(texts = []) {
  const set = new Set(queryAll('outgoingMessage').map(messageKey));
  set.textBase = countTextInChat(texts);
  return set;
}

/**
 * 兜底：不依赖消息元素的选择器，直接在聊天区（不含底部输入框）里找文字等于 texts 之一的地方，
 * 返回找到的元素（每条消息只算一次：取最外层仍然匹配的元素）。WhatsApp 改版导致消息选择器失效时也能用。
 */
function findTextInChat(texts) {
  const wanted = (texts || []).filter((t) => normalizeText(t));
  const panel = query('chatPanel');
  if (!panel || !wanted.length) return [];
  const maxLen = Math.max(...wanted.map((t) => normalizeText(t).length)) + 20;
  const hits = [];
  for (const el of panel.querySelectorAll('span, div')) {
    if (el.closest('footer') || el.closest('[contenteditable="true"]')) continue;
    const t = normalizeText(readRichText(el));
    if (!t || t.length > maxLen || !matchesAnyText(t, wanted)) continue;
    const parent = el.parentElement;
    if (parent && parent !== panel && matchesAnyText(normalizeText(readRichText(parent)), wanted)) continue; // 只算最外层
    hits.push(el);
  }
  return hits;
}

function countTextInChat(texts) {
  return findTextInChat(texts).length;
}

/**
 * 等待 /send 链接打开对话的结果：
 * - 输入框出现且内容已填好 → { ok: true, before, usedFallback }
 * - 出现「号码无效」弹窗 → 关闭弹窗，{ ok: false, reason: '号码未注册 WhatsApp' }
 * - 未登录 → { ok: false, fatal: true, reason }
 * - 超时 → { ok: false, reason: '页面超时' }
 * 预填内容没有出现时，先 focus 输入框再用 insertText 写入。
 */
export async function waitForChatResult(text, { timeout = OPEN_TIMEOUT_MS, loadTimeout = LOAD_TIMEOUT_MS, signal } = {}) {
  // 1. 等 WhatsApp 页面加载完成（或发现未登录）
  const loadDeadline = Date.now() + loadTimeout;
  while (!query('appReady')) {
    if (query('loginQr')) return { ok: false, fatal: true, reason: REASON.NOT_LOGGED_IN };
    if (Date.now() >= loadDeadline) return { ok: false, reason: REASON.TIMEOUT };
    await sleep(500, signal);
  }

  // 2. 等对话打开或出现号码无效弹窗
  const deadline = Date.now() + timeout;
  let composeSeenAt = 0;
  let insertedAt = 0;
  let invalidSince = 0;
  while (Date.now() < deadline) {
    const box = query('composeBox');
    // 对话打开了就以对话为准；只有没打开对话、且「号码无效」弹窗持续出现时才判定号码未注册
    const dialog = box ? null : findInvalidDialog();
    if (dialog) {
      invalidSince ||= Date.now();
      if (Date.now() - invalidSince >= INVALID_STABLE_MS) {
        const dialogText = (dialog.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        await closeDialog(dialog);
        return { ok: false, reason: REASON.NOT_REGISTERED, dialogText };
      }
    } else {
      invalidSince = 0;
    }
    if (box) {
      if (composeHasText(box, text)) {
        return { ok: true, before: snapshotOutgoing([text]), usedFallback: Boolean(insertedAt) };
      }
      composeSeenAt ||= Date.now();
      if (!insertedAt && Date.now() - composeSeenAt > 2500) {
        insertText(box, text);
        insertedAt = Date.now();
      } else if (insertedAt && Date.now() - insertedAt > 2000) {
        return { ok: false, reason: REASON.FILL_FAILED };
      }
    }
    await sleep(300, signal);
  }
  return { ok: false, reason: REASON.TIMEOUT };
}

// 「号码无效」弹窗要连续出现这么久才算数（避免页面加载过程中一闪而过的提示）
const INVALID_STABLE_MS = 1500;
const DIALOG_MAX_TEXT = 300;

/** 元素是否真的显示在页面上。 */
function isVisible(el) {
  if (!el || el.closest('[aria-hidden="true"]')) return false;
  const rect = el.getBoundingClientRect?.();
  return Boolean(rect && rect.width > 0 && rect.height > 0);
}

/** 找可见的、文字简短的「号码无效」弹窗（大段文字的容器不算）。 */
function findInvalidDialog() {
  return (
    queryAll('invalidNumberDialog').find((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return text.length > 0 && text.length <= DIALOG_MAX_TEXT && isVisible(el);
    }) || null
  );
}

async function closeDialog(dialog) {
  const ok = query('invalidNumberDialogOk', dialog);
  if (ok) ok.click();
  else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(300);
}

/**
 * 在用户按回车或点击发送后，确认聊天记录里出现了这条消息。
 * - 先等待一条新的「自己发出的消息」出现（appearTimeout，人工模式不限时；可通过 signal 取消）；
 * - 再等它出现「已发出」对勾；页面上既没有对勾也没有时钟时（选择器失效），2 秒后视为已发出；
 * - 一直显示时钟超过 ackTimeout 则抛错。
 * 返回 { text: 实际发出的文字, matched: 是否与预期开场白一致 }。
 */
export async function detectSent({
  expectedText = '',
  before = snapshotOutgoing([expectedText]),
  signal,
  ackTimeout = ACK_TIMEOUT_MS,
  appearTimeout = MANUAL_WAIT_MS,
  appearTimeoutReason = REASON.NOT_CONFIRMED,
} = {}) {
  const textBase = before.textBase ?? 0;
  // 1. 等新消息出现：优先按消息元素（data-id / message-out）找；找不到时按文字兜底（聊天区里这段文字比发送前多了一处）
  let key = null;
  let textHit = null;
  const appearDeadline = Date.now() + appearTimeout;
  while (key === null && textHit === null) {
    const list = queryAll('outgoingMessage');
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const k = messageKey(list[i]);
      if (!before.has(k)) {
        key = k;
        break;
      }
    }
    if (key === null && expectedText) {
      // 文字兜底要求输入框里已经没有这段文字（说明是你发出去的，而不是对方恰好发了同样的话）
      const box = query('composeBox');
      if (!box || !composeHasText(box, expectedText)) {
        const hits = findTextInChat([expectedText]);
        if (hits.length > textBase) textHit = hits[hits.length - 1];
      }
    }
    if (key === null && textHit === null) {
      if (Date.now() >= appearDeadline) throw new Error(appearTimeoutReason);
      await sleep(500, signal);
    }
  }

  // 2. 等「已发出」：找这条消息所在的整行，看对勾 / 时钟；两者都找不到（选择器失效）时 2 秒后视为已发出
  const rowOf = (el) => el.closest('[role="row"]') || el.closest('[data-id]') || el.closest('[class*="message-"]') || el.parentElement?.parentElement || el;
  const findMessage = () => {
    if (key !== null) return queryAll('outgoingMessage').find((el) => messageKey(el) === key) || null;
    const hits = findTextInChat([expectedText]);
    return hits.length > textBase ? rowOf(hits[hits.length - 1]) : null;
  };
  const result = (el) => {
    const text = key !== null ? readRichText(query('messageText', el) || el).trim() : expectedText;
    return { text, matched: normalizeText(text) === normalizeText(expectedText), detectedBy: key !== null ? 'element' : 'text' };
  };

  const deadline = Date.now() + ackTimeout;
  let unknownSince = 0;
  for (;;) {
    const el = findMessage();
    if (el) {
      if (query('messageAck', el)) return result(el);
      if (query('messagePending', el)) {
        unknownSince = 0;
      } else {
        unknownSince ||= Date.now();
        if (Date.now() - unknownSince > 2000) return result(el);
      }
    }
    if (Date.now() >= deadline) throw new Error(REASON.ACK_TIMEOUT);
    await sleep(500, signal);
  }
}

/**
 * 自动发送：点击发送按钮（等待最多 5 秒出现）。找不到按钮时抛出「找不到发送按钮」，
 * 不会改用回车键等其他方式，保证「没找到按钮 = 一定没发出」，可以安全重试。
 */
export async function clickSend({ signal, timeout = 5000 } = {}) {
  let button;
  try {
    button = await waitFor('sendButton', timeout, { signal });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error(REASON.NO_SEND_BUTTON);
  }
  (button.closest('button,[role="button"]') || button).click();
}

/**
 * 断点续发前的核对：打开对话（不预填），看聊天记录里是否已有这条消息。
 * texts：可能发出过的内容（当时选中的开场白、所有模板渲染结果等）。
 * 返回 { ok: true, found, text } 或 { ok: false, reason, fatal }。
 */
export async function checkAlreadySent(texts, { timeout = OPEN_TIMEOUT_MS, loadTimeout = LOAD_TIMEOUT_MS, signal } = {}) {
  const loadDeadline = Date.now() + loadTimeout;
  while (!query('appReady')) {
    if (query('loginQr')) return { ok: false, fatal: true, reason: REASON.NOT_LOGGED_IN };
    if (Date.now() >= loadDeadline) return { ok: false, reason: REASON.TIMEOUT };
    await sleep(500, signal);
  }

  const deadline = Date.now() + timeout;
  let invalidSince = 0;
  for (;;) {
    if (query('composeBox')) break;
    const dialog = findInvalidDialog();
    if (dialog) {
      invalidSince ||= Date.now();
      if (Date.now() - invalidSince >= INVALID_STABLE_MS) {
        const dialogText = (dialog.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        await closeDialog(dialog);
        return { ok: false, reason: REASON.NOT_REGISTERED, dialogText };
      }
    } else {
      invalidSince = 0;
    }
    if (Date.now() >= deadline) return { ok: false, reason: REASON.TIMEOUT };
    await sleep(300, signal);
  }

  // 等聊天记录加载稳定：消息数量 1.5 秒不变，最多等 6 秒。
  let last = -1;
  let stableSince = Date.now();
  const settleDeadline = Date.now() + 6000;
  while (Date.now() < settleDeadline) {
    const n = queryAll('outgoingMessage').length + countTextInChat(texts);
    if (n !== last) {
      last = n;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 1500) {
      break;
    }
    await sleep(300, signal);
  }

  const messages = queryAll('outgoingMessage');
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const raw = readRichText(query('messageText', messages[i]) || messages[i]).trim();
    if (matchesAnyText(raw, texts)) return { ok: true, found: true, text: raw };
  }
  // 兜底：消息元素的选择器可能已失效，直接在聊天区里找这段文字。宁可多认（不发），绝不重复发送。
  const hits = findTextInChat(texts);
  if (hits.length) return { ok: true, found: true, text: readRichText(hits[hits.length - 1]).trim(), detectedBy: 'text' };
  return { ok: true, found: false };
}

// ---------- 驱动接口 ----------

/** 页面已加载完成且已登录。 */
export async function isReady() {
  return Boolean(query('appReady')) && !query('loginQr');
}

/** DOM 方式无法提前判断号码是否注册（要打开对话才知道），返回 unknown。 */
export async function checkNumber() {
  return 'unknown';
}

/**
 * 自动发送：对话必须已经通过 /send 链接打开并填好内容（waitForChatResult 成功）。
 * 点击发送按钮，再确认聊天记录里出现了这条消息并已发出。
 * before：waitForChatResult 返回的 before（发送前已有的消息）。
 */
export async function sendText(phone, text, { signal, before } = {}) {
  try {
    await clickSend({ signal });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new DriverError(REASON.NO_SEND_BUTTON, { possiblySent: false });
  }
  try {
    const sent = await detectSent({ expectedText: text, before, signal, appearTimeout: APPEAR_TIMEOUT_MS });
    return { text: sent.text, matched: sent.matched, detectedBy: sent.detectedBy };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new DriverError(err.message, { possiblySent: true });
  }
}

/** 从消息行的 data-id（形如 false_8613800138000@c.us_3EB0…）取出对话 ID。 */
export function chatIdOfMessage(el) {
  const id = el.closest('[data-id]')?.getAttribute('data-id') || '';
  const m = /^(?:true|false)_(.+?@(?:c\.us|lid|g\.us|broadcast|newsletter))_/.exec(id);
  return m ? m[1] : '';
}

function phoneOfChat(chatId) {
  return chatId.endsWith('@c.us') ? chatId.split('@')[0] : '';
}

/** 用 MutationObserver 监听页面变化，回调做了 300 毫秒防抖。返回取消监听的函数。 */
function observePage(onChange) {
  let timer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(onChange, 300);
  });
  const start = () => observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}

/**
 * 收到新消息时回调。DOM 方式只能看到当前打开的对话（用 MutationObserver 监听）。
 * 号码从消息的 data-id 里取（@lid 对话取不到号码，phone 为空）。只回调对方发来的消息。
 */
/**
 * 只把「新出现在对话最下面」的消息当作新消息：切换对话、往上翻加载出来的历史消息不算。
 * 返回 isFresh(el)：对话标题变了就把当前所有消息记为已见；只看最后几条消息。
 */
function freshTracker(seen) {
  let title = chatTitleText();
  return (el) => {
    const now = chatTitleText();
    if (now !== title) {
      // 换了对话：把这个对话里已经有的消息都记为已见
      title = now;
      for (const row of [...queryAll('incomingMessage'), ...queryAll('outgoingMessage')]) seen.add(messageKey(row));
      return false;
    }
    const rows = queryAll('chatMessage');
    const index = rows.findIndex((r) => r === el || r.contains(el) || el.contains(r));
    return index < 0 || index >= rows.length - 5;
  };
}

/** 发送图片：DOM 驱动不支持（需要切换到 wa-js 驱动）。 */
export async function sendImage() {
  throw new DriverError('图片需要切换到 wa-js 驱动', { possiblySent: false });
}

/**
 * 自己发出的新消息（当前打开的对话）：插件发的和手动发的都会报告，由后台区分（判断「人工接管」）。
 * callback({ id, phone, chatId, text, type, at })
 */
export function onOutgoingMessage(callback) {
  const seen = new Set(queryAll('outgoingMessage').map(messageKey));
  const isFresh = freshTracker(seen);
  return observePage(() => {
    for (const el of queryAll('outgoingMessage')) {
      const key = messageKey(el);
      if (seen.has(key)) continue;
      if (!isFresh(el)) {
        seen.add(key);
        continue;
      }
      seen.add(key);
      const chatId = chatIdOfMessage(el);
      if (chatId && !/@(c\.us|lid)$/.test(chatId)) continue;
      const text = readRichText(query('messageText', el) || el).trim();
      const phone = phoneOfChat(chatId) || currentChatPhone();
      try {
        callback({ id: typeof key === 'string' ? key : '', chatId: chatId || (phone ? `${phone}@c.us` : ''), phone, text, type: typeOf(el, text), at: Date.now() });
      } catch (err) {
        console.warn('[建联助手:DOM 驱动] 发出消息回调出错', err);
      }
    }
  });
}

export function onIncomingMessage(callback) {
  const seen = new Set(queryAll('incomingMessage').map(messageKey));
  const isFresh = freshTracker(seen);
  return observePage(() => {
    for (const el of queryAll('incomingMessage')) {
      const key = messageKey(el);
      if (seen.has(key)) continue;
      if (!isFresh(el)) {
        seen.add(key);
        continue;
      }
      seen.add(key);
      const chatId = chatIdOfMessage(el);
      if (chatId && !/@(c\.us|lid)$/.test(chatId)) continue; // 群聊等不处理
      const text = readRichText(query('messageText', el) || el).trim();
      const phone = phoneOfChat(chatId) || currentChatPhone();
      try {
        callback({ id: typeof key === 'string' ? key : '', chatId: chatId || (phone ? `${phone}@c.us` : ''), phone, text, at: Date.now() });
      } catch (err) {
        console.warn('[建联助手:DOM 驱动] 新消息回调出错', err);
      }
    }
  });
}

/** 聊天列表里有未读标记的对话数量变化时回调（DOM 方式看不到其他对话的内容，只能提示）。 */
export function onUnreadChange(callback) {
  let last = -1;
  return observePage(() => {
    const n = queryAll('unreadBadge').length;
    if (n === last) return;
    last = n;
    callback(n);
  });
}

/** 当前打开的对话是不是这个号码（看对话里消息的 data-id）。 */
export function isChatOpenFor(phone) {
  if (!query('composeBox')) return false;
  const rows = [...queryAll('outgoingMessage'), ...queryAll('incomingMessage')];
  return rows.some((el) => phoneOfChat(chatIdOfMessage(el)) === phone) || currentChatPhone() === String(phone);
}

/**
 * 自动回复：只能回复当前打开的对话。把内容写进输入框，点击发送并确认。
 * 当前打开的不是这个客户时抛错（不会发出）。
 */
export async function replyInOpenChat(phone, text, { signal } = {}) {
  if (!isChatOpenFor(phone)) throw new DriverError('当前打开的不是该客户的对话（DOM 驱动只能回复当前对话）');
  const box = query('composeBox');
  if (normalizeText(readRichText(box))) throw new DriverError('输入框里已有未发送的内容，为避免误发没有自动回复');
  const before = snapshotOutgoing();
  insertText(box, text);
  await sleep(300, signal);
  if (!composeHasText(box, text)) throw new DriverError(REASON.FILL_FAILED);
  return sendText(phone, text, { signal, before });
}

// ---------- 读取聊天记录 ----------

/** 一条消息是自己发的（out）还是对方发的（in）。 */
function sideOf(el) {
  const id = el.getAttribute('data-id') || '';
  if (id.startsWith('true_')) return 'out';
  if (id.startsWith('false_')) return 'in';
  if (el.classList.contains('message-out')) return 'out';
  if (el.classList.contains('message-in')) return 'in';
  return messageSide(el);
}

function typeOf(el, text) {
  if (el.querySelector('audio, [data-icon*="audio"], [data-icon*="ptt"], [data-testid*="audio"], [data-testid*="ptt"]')) return 'ptt';
  if (el.querySelector('[data-testid*="sticker"]')) return 'sticker';
  if (el.querySelector('[data-testid*="document"], [data-icon*="document"]')) return 'document';
  if (el.querySelector('video, [data-testid*="video"]')) return 'video';
  if (el.querySelector('img[src^="blob:"], img[src^="data:image"], [data-testid*="image"]')) return text ? 'image' : 'image';
  return text ? 'chat' : 'other';
}

/** 消息时间：旧版 data-pre-plain-text 有完整日期；新版只有「10:21」，读不准日期时返回 NaN。 */
function timeOf(el) {
  const pre = el.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text') || '';
  const m = /\[(\d{1,2}):(\d{2})(?:\s*([AP]M))?,\s*(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})\]/i.exec(pre);
  if (!m) return NaN;
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  const [a, b, c] = [Number(m[4]), Number(m[5]), Number(m[6])];
  // 常见格式：月/日/年（英文）或 年/月/日（中文）
  const [y, mo, d] = a > 31 ? [a, b, c] : [c < 100 ? 2000 + c : c, a, b];
  return new Date(y, mo - 1, d, h, Number(m[2])).getTime();
}

/** 读取当前对话里已加载的全部消息（从旧到新）：{ fromMe, at, type, text }。 */
export function readChatMessages() {
  return queryAll('chatMessage')
    .map((el) => {
      const side = sideOf(el);
      if (!side) return null;
      const text = readRichText(query('messageText', el)).trim();
      return { fromMe: side === 'out', at: timeOf(el), type: typeOf(el, text), text };
    })
    .filter(Boolean);
}

/**
 * 打开对话后等聊天记录加载（/send?phone= 链接，不预填）：等页面加载、对话打开或号码无效弹窗，再等消息数量稳定。
 * 返回 { ok: true } 或 { ok: false, reason, fatal }。
 */
export async function openChatForReading({ timeout = OPEN_TIMEOUT_MS, loadTimeout = LOAD_TIMEOUT_MS, signal } = {}) {
  const loadDeadline = Date.now() + loadTimeout;
  while (!query('appReady')) {
    if (query('loginQr')) return { ok: false, fatal: true, reason: REASON.NOT_LOGGED_IN };
    if (Date.now() >= loadDeadline) return { ok: false, reason: REASON.TIMEOUT };
    await sleep(500, signal);
  }
  const deadline = Date.now() + timeout;
  let invalidSince = 0;
  for (;;) {
    if (query('composeBox')) break;
    const dialog = findInvalidDialog();
    if (dialog) {
      invalidSince ||= Date.now();
      if (Date.now() - invalidSince >= INVALID_STABLE_MS) {
        const dialogText = (dialog.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        await closeDialog(dialog);
        return { ok: false, reason: REASON.NOT_REGISTERED, dialogText };
      }
    } else {
      invalidSince = 0;
    }
    if (Date.now() >= deadline) return { ok: false, reason: REASON.TIMEOUT };
    await sleep(300, signal);
  }
  let last = -1;
  let stableSince = Date.now();
  const settleDeadline = Date.now() + 6000;
  while (Date.now() < settleDeadline) {
    const n = queryAll('chatMessage').length;
    if (n !== last) {
      last = n;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 1500) {
      break;
    }
    await sleep(300, signal);
  }
  return { ok: true };
}

function assertChatOpenFor(phone) {
  if (!query('chatPanel') || !query('composeBox')) throw new DriverError('没有打开对话，读不到聊天记录');
  if (currentChatPhone() !== String(phone)) {
    throw new DriverError('DOM 驱动只能读取当前打开的对话：请先在 WhatsApp 里打开这位客户的对话（或切换到 wa-js 驱动）');
  }
}

/** 最近 limit 条消息（从旧到新）。只能读当前打开的、属于这个号码的对话，且只能读到页面已加载的部分。 */
export async function getRecentMessages(phone, limit = 20) {
  assertChatOpenFor(phone);
  return readChatMessages().slice(-limit);
}

/**
 * since 之后对方有没有发来消息。DOM 读不准消息日期，所以优先按位置判断：
 * 找到我们上次发出的那条（lastSentTexts 之一），看它后面有没有对方的消息。
 * anyMine：我发的最后一条消息就算（回复后跟进用，那条可能是我手动发的）。
 * 找不到上次发出的消息、又有对方消息时无法判断 → 抛错（调用方推迟，不发送）。
 */
export async function hasReplySince(phone, since, { lastSentTexts = [], anyMine = false } = {}) {
  assertChatOpenFor(phone);
  const messages = readChatMessages();
  if (!messages.length) throw new DriverError('没有读到任何消息（聊天记录可能还没加载），无法确认对方是否回复');
  let lastMine = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].fromMe && (anyMine || matchesAnyText(messages[i].text, lastSentTexts))) {
      lastMine = i;
      break;
    }
  }
  if (lastMine >= 0) return { replies: repliesSince(messages, 0, lastMine), total: messages.length };
  if (Number.isFinite(Number(since)) && messages.every((m) => Number.isFinite(m.at))) {
    return { replies: repliesSince(messages, Number(since)), total: messages.length };
  }
  // 不看时间（DOM 读到的时间可能为空），只要有任何一条对方消息就无法判断
  const anyIncoming = messages.some((m) => !m.fromMe && !isSystemMessage(m));
  if (!anyIncoming) return { replies: [], total: messages.length };
  throw new DriverError('在聊天记录里找不到上次发出的消息，无法确认对方是否回复');
}
