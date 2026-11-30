// WhatsApp Web 页面操作封装。只通过 selectors.js 定位元素。
// 本文件在内容脚本里通过动态 import 加载；后台也会引用 buildSendUrl（顶层不能访问 DOM）。
// 本阶段只做人工确认模式：填好内容后由用户按回车发送，这里不会自动点击发送。
import { SELECTORS, query, queryAll, checkSelectors } from './selectors.js';

export { checkSelectors };

export const OPEN_TIMEOUT_MS = 30_000; // 页面加载完成后，等待对话打开的时间
export const LOAD_TIMEOUT_MS = 60_000; // 等待 WhatsApp 页面本身加载完成的时间
export const ACK_TIMEOUT_MS = 60_000; // 消息出现后，等待「已发出」对勾的时间

export const REASON = Object.freeze({
  NOT_REGISTERED: '号码未注册 WhatsApp',
  TIMEOUT: '页面超时',
  NOT_LOGGED_IN: 'WhatsApp 未登录，请先在 WhatsApp 网页版扫码登录',
  FILL_FAILED: '无法把开场白填入输入框',
});

function abortError() {
  return new DOMException('已取消', 'AbortError');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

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

export function buildSendUrl(phone, text) {
  return `https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}`;
}

/**
 * 跳转到 /send 链接打开对话。会刷新整个页面，当前脚本随之结束。
 * 调用前，调用方（后台队列）必须已把任务状态存进 storage；页面重新加载后由 content.js 接着执行。
 */
export function openChat(phone, text) {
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

/** 比较用：去掉零宽字符，所有空白压成一个空格。 */
export function normalizeText(s) {
  return String(s ?? '')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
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

/** 消息的唯一标识：优先用所在行的 data-id，没有时用元素本身。 */
function messageKey(el) {
  return el.closest('[data-id]')?.getAttribute('data-id') || el;
}

/** 记录当前对话里已有的「自己发出的消息」，用于之后判断哪条是新发出的。 */
export function snapshotOutgoing() {
  return new Set(queryAll('outgoingMessage').map(messageKey));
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
  while (Date.now() < deadline) {
    const dialog = query('invalidNumberDialog');
    if (dialog) {
      await closeDialog(dialog);
      return { ok: false, reason: REASON.NOT_REGISTERED };
    }
    const box = query('composeBox');
    if (box) {
      if (composeHasText(box, text)) {
        return { ok: true, before: snapshotOutgoing(), usedFallback: Boolean(insertedAt) };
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

async function closeDialog(dialog) {
  const ok = query('invalidNumberDialogOk', dialog);
  if (ok) ok.click();
  else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(300);
}

/**
 * 在用户按回车或点击发送后，确认聊天记录里出现了这条消息。
 * - 先等待一条新的「自己发出的消息」出现（不限时，用户可能在检查内容；可通过 signal 取消）；
 * - 再等它出现「已发出」对勾；页面上既没有对勾也没有时钟时（选择器失效），2 秒后视为已发出；
 * - 一直显示时钟超过 ackTimeout 则抛错。
 * 返回 { text: 实际发出的文字, matched: 是否与预期开场白一致 }。
 */
export async function detectSent({ expectedText = '', before = snapshotOutgoing(), signal, ackTimeout = ACK_TIMEOUT_MS } = {}) {
  let key = null;
  while (key === null) {
    const list = queryAll('outgoingMessage');
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const k = messageKey(list[i]);
      if (!before.has(k)) {
        key = k;
        break;
      }
    }
    if (key === null) await sleep(500, signal);
  }

  const findMessage = () => queryAll('outgoingMessage').find((el) => messageKey(el) === key) || null;
  const result = (el) => {
    const text = readRichText(query('messageText', el) || el).trim();
    return { text, matched: normalizeText(text) === normalizeText(expectedText) };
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
    if (Date.now() >= deadline) throw new Error('消息一直显示「发送中」，未能确认发出');
    await sleep(500, signal);
  }
}
