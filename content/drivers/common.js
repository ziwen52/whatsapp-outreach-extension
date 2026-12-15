// 发送驱动的公共部分：失败原因、/send 链接、文字比较、可取消的等待。
// 后台（service worker）也会引用本文件，顶层不能访问 DOM。
//
// 驱动接口（dom-driver.js / wajs-driver.js 都实现）：
//   name                         驱动名：'dom' | 'wajs'
//   isReady()                    → Promise<boolean>  页面 / 驱动是否可以发送
//   checkNumber(phone)           → Promise<'registered' | 'not_registered' | 'unknown'>
//   sendText(phone, text, opts)  → Promise<{ text }>  发送并确认已发出；失败抛出 DriverError
//   以下只有 wa-js 驱动有（v0.14.0 起 DOM 驱动只用来发开场白和跟进）：
//   onIncomingMessage(callback)  → 取消订阅的函数；callback({ phone, chatId, text, at })
//   onOutgoingMessage(callback)  → 自己发出的新消息（插件发的和手动发的）；callback({ phone, chatId, text, type, at })
//   sendImage(phone, { base64, mimetype, filename }, caption, opts) → 发送一张图片
//   getRecentMessages(phone, limit) → Promise<[{ fromMe, at, type, text }]>（从旧到新；at 是毫秒，读不到时间时为 NaN）
//   hasReplySince(phone, since, { lastSentTexts }) → Promise<{ replies: [对方消息] }>；读取失败时抛错（调用方不得因此发送）

export const DRIVER = Object.freeze({ DOM: 'dom', WAJS: 'wajs' });

// 系统消息类型（加密提示、群通知、未解密、通话记录、撤回等），不算对方回复（v0.18.1 补全；说明见 shared/coop-detect.js 的 isUserMessage）。
// content/drivers/wajs-bridge.js（页面里的普通脚本，不能 import）有同一份，改一处要同步。
export const SYSTEM_MESSAGE_TYPES = Object.freeze([
  'e2e_notification', 'notification', 'notification_template', 'group_notification', 'gp2', 'protocol', 'ciphertext', 'call_log',
  'revoked', 'broadcast_notification', 'pinned_message', 'keep_in_chat', 'reaction',
]);
const SYSTEM_TYPES = new Set(SYSTEM_MESSAGE_TYPES);

export function isSystemMessage(msg) {
  return Boolean(msg?.isNotification) || SYSTEM_TYPES.has(String(msg?.type || '').toLowerCase());
}

/**
 * 在聊天消息（从旧到新）里找 since 之后对方发来的消息：任何类型都算（文字、图片、语音、表情……），系统消息除外。
 * afterIndex ≥ 0 时不看时间，只看这一条之后的消息（DOM 驱动读不到准确时间时用）。
 */
export function repliesSince(messages, since, afterIndex = -1) {
  return (messages || []).filter((m, i) => {
    if (m.fromMe || isSystemMessage(m)) return false;
    if (afterIndex >= 0) return i > afterIndex;
    return Number(m.at) > since;
  });
}

export const REASON = Object.freeze({
  NOT_REGISTERED: '号码未注册 WhatsApp',
  TIMEOUT: '页面超时',
  NOT_LOGGED_IN: 'WhatsApp 未登录，请先在 WhatsApp 网页版扫码登录',
  FILL_FAILED: '无法把开场白填入输入框',
  NO_SEND_BUTTON: '找不到发送按钮',
  NOT_CONFIRMED: '点击发送后没有在聊天记录里看到这条消息',
  ACK_TIMEOUT: '消息一直显示「发送中」，未能确认发出',
  DRIVER_NOT_READY: 'wa-js 驱动未就绪',
  CHECK_FAILED: '核对聊天记录失败',
  SEND_ERROR: 'wa-js 发送出错',
  MANUAL_TIMEOUT: '等待手动发送超时',
});

export const OPEN_TIMEOUT_MS = 30_000; // 页面加载完成后，等待对话打开的时间
export const LOAD_TIMEOUT_MS = 60_000; // 等待 WhatsApp 页面本身加载完成的时间
export const ACK_TIMEOUT_MS = 60_000; // 消息出现后，等待「已发出」的时间
export const APPEAR_TIMEOUT_MS = 20_000; // 自动发送后，等待消息出现在聊天记录里的时间
export const MANUAL_WAIT_MS = 30 * 60_000; // 人工确认模式下，等用户按回车的最长时间

/**
 * 驱动抛出的错误。
 * possiblySent：消息可能已经发出（后台会先核对聊天记录，绝不直接重发）。
 * driverError：驱动自身出错（不是号码未注册这类正常结果），用于 wa-js 连续出错自动切回 DOM。
 */
export class DriverError extends Error {
  constructor(message, { possiblySent = false, driverError = false } = {}) {
    super(message);
    this.name = 'DriverError';
    this.possiblySent = possiblySent;
    this.driverError = driverError;
  }
}

export function abortError() {
  return new DOMException('已取消', 'AbortError');
}

export function isAbort(err) {
  return err?.name === 'AbortError';
}

/** 给 promise 加超时：超时后 reject（Error(message)）。所有跨页面的消息往来都要用。 */
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || `等待超时（${Math.round(ms / 1000)} 秒）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function sleep(ms, signal) {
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

/** /send 链接；text 为空时只打开对话、不预填内容（用于核对是否已发过）。 */
export function buildSendUrl(phone, text = '') {
  const base = `https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}`;
  return text ? `${base}&text=${encodeURIComponent(text)}` : base;
}

/** 比较用：去掉零宽字符，所有空白压成一个空格。 */
export function normalizeText(s) {
  return String(s ?? '')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去掉 WhatsApp 长消息折叠时末尾的省略号和「阅读更多」。 */
function stripReadMore(s) {
  return s.replace(/\s*(…|\.\.\.)?\s*(Read more|阅读更多|阅读全文|展开)?\s*$/i, '').trim();
}

/** 聊天记录里的一条消息是否就是 texts 之一（兼容长消息被折叠）。 */
export function matchesAnyText(actual, texts) {
  const a = normalizeText(actual);
  if (!a) return false;
  const wants = [...new Set(texts.map(normalizeText).filter(Boolean))];
  const shown = stripReadMore(a);
  return wants.some((w) => a === w || (shown.length >= 20 && w.startsWith(shown)));
}
