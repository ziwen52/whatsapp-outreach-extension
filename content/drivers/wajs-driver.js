// wa-js 驱动（推荐，v0.14.0 起默认）：通过注入页面的 WPPConnect/WA-JS（全局对象 WPP）直接调用 WhatsApp Web 内部函数，
// 不刷新页面、不依赖页面元素定位。
//
// 本文件运行在内容脚本（隔离环境）里；WPP 运行在页面自己的环境（MAIN world）里，由后台注入
// vendor/wppconnect-wa.js 和 wajs-bridge.js。两边只通过 window.postMessage 通信，只接受带固定标识的消息。
// 驱动接口见 common.js。
import { REASON, DriverError, MANUAL_WAIT_MS, sleep, abortError, matchesAnyText, withTimeout, repliesSince } from './common.js';

export const name = 'wajs';

const TAG = '__WA_OUTREACH_BRIDGE_V1__';
const INIT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 30_000;

let seq = 0;
const pending = new Map(); // 请求 id → { resolve, reject, timer }
const listeners = { stream_mode: new Set(), incoming: new Set(), outgoing: new Set(), ready: new Set(), lid: new Set() };

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const msg = event.data;
  if (!msg || msg.tag !== TAG) return;
  if (msg.dir === 'res') {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(Object.assign(new Error(msg.error?.message || '未知错误'), msg.error || {}));
  } else if (msg.dir === 'evt') {
    for (const cb of listeners[msg.event] || []) {
      try {
        cb(msg.data);
      } catch (err) {
        console.warn('[建联助手:wa-js] 事件回调出错', err);
      }
    }
  }
});

/** 调用桥接脚本里的方法。timeout 为 0 表示不限时（可通过 signal 取消）。 */
function call(method, params = {}, { timeout = CALL_TIMEOUT_MS, signal } = {}) {
  const id = `${Date.now()}-${++seq}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = timeout
      ? setTimeout(() => {
          pending.delete(id);
          reject(new Error(`wa-js 调用 ${method} 超时`));
        }, timeout)
      : null;
    pending.set(id, { resolve, reject, timer });
    signal?.addEventListener(
      'abort',
      () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        window.postMessage({ tag: TAG, dir: 'req', id: `${id}-cancel`, method: 'cancel', params: { reqId: id } }, location.origin);
        reject(abortError());
      },
      { once: true },
    );
    window.postMessage({ tag: TAG, dir: 'req', id, method, params }, location.origin);
  });
}

// ---------- 初始化 ----------

let readyStatus = null;

/** 查询桥接状态；桥接还没注入时返回 null。 */
export async function getStatus() {
  try {
    return await call('status', {}, { timeout: 2000 });
  } catch {
    return null;
  }
}

/**
 * 请后台注入 wa-js 和桥接脚本，等待 WPP 就绪并检查所需函数。
 * 返回 { ok: true, status } 或 { ok: false, reason }。失败后可再次调用重试。
 */
export async function init({ signal, timeout = INIT_TIMEOUT_MS } = {}) {
  if (readyStatus) return { ok: true, status: readyStatus };
  let injected;
  try {
    injected = await withTimeout(chrome.runtime.sendMessage({ type: 'content:injectWajs' }), 30_000, '后台注入超时（30 秒）');
  } catch (err) {
    return { ok: false, reason: `${REASON.DRIVER_NOT_READY}：无法联系后台（${err.message}）` };
  }
  if (!injected?.ok) return { ok: false, reason: `${REASON.DRIVER_NOT_READY}：注入失败（${injected?.error || '未知原因'}）` };

  const deadline = Date.now() + timeout;
  for (;;) {
    const status = await getStatus();
    if (status?.loaded && status.missing.length) {
      return { ok: false, reason: `${REASON.DRIVER_NOT_READY}：当前 wa-js 缺少函数 ${status.missing.join('、')}` };
    }
    if (status?.ready) {
      readyStatus = status;
      return { ok: true, status };
    }
    if (Date.now() >= deadline) return { ok: false, reason: `${REASON.DRIVER_NOT_READY}：等待 WPP 就绪超时（${Math.round(timeout / 1000)} 秒）` };
    await sleep(1000, signal);
  }
}

/** 连接状态变化（例如 TOS_BLOCK 封禁）时回调。 */
export function onStreamMode(callback) {
  listeners.stream_mode.add(callback);
  return () => listeners.stream_mode.delete(callback);
}

// ---------- 驱动接口 ----------

export async function isReady() {
  const status = await getStatus();
  return Boolean(status?.ready && !status.missing.length);
}

export async function checkNumber(phone) {
  try {
    return await call('checkNumber', { phone });
  } catch (err) {
    console.warn('[建联助手:wa-js] 查询号码失败，按「不确定」处理', err?.message || err);
    return 'unknown';
  }
}

/** 直接发送并等到「已发出」。chatId：可选，直接发到这个对话（自动回复用）。失败抛出 DriverError。 */
export async function sendText(phone, text, { signal, chatId } = {}) {
  try {
    const res = await call('sendText', { phone, text, chatId }, { timeout: 120_000, signal });
    return { text: res.text ?? text, matched: true };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    if (err.code === 'NOT_REGISTERED') throw new DriverError(REASON.NOT_REGISTERED);
    throw new DriverError(err.message || REASON.SEND_ERROR, { possiblySent: err.possiblySent !== false, driverError: true });
  }
}

/** 最近 limit 条消息（从旧到新）。读取失败时抛 DriverError。 */
export async function getRecentMessages(phone, limit = 20, { chatId } = {}) {
  try {
    const res = await call('messages', { phone, chatId, limit });
    return res.messages || [];
  } catch (err) {
    if (err.code === 'NOT_REGISTERED') throw new DriverError(REASON.NOT_REGISTERED);
    throw new DriverError(`读取聊天记录失败：${err.message}`, { driverError: true });
  }
}

/** 当前打开的对话：{ phone, name }。 */
export async function getCurrentChat() {
  const res = await call('activeChat', {});
  return { phone: res.phone || '', name: res.name || '' };
}

/** since（毫秒）之后对方有没有发来任何消息。读取失败时抛错，调用方不得因此发送。 */
export async function hasReplySince(phone, since) {
  const messages = await getRecentMessages(phone, 50);
  return { replies: repliesSince(messages, Number(since) || 0), total: messages.length };
}

/** 自己发出的新消息（插件发的和手动发的），用于判断「人工接管」。 */
export function onOutgoingMessage(callback) {
  listeners.outgoing.add(callback);
  call('subscribeIncoming').catch((err) => console.warn('[建联助手:wa-js] 订阅新消息失败', err?.message || err));
  return () => listeners.outgoing.delete(callback);
}

/** 发送一张图片：image = { base64, mimetype, filename }，caption 可空。失败时抛 DriverError。 */
export async function sendImage(phone, image, caption = '', { signal, chatId } = {}) {
  try {
    await call('sendImage', { phone, chatId, ...image, caption }, { timeout: 150_000, signal });
    return { ok: true };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    if (err.code === 'NOT_REGISTERED') throw new DriverError(REASON.NOT_REGISTERED);
    throw new DriverError(err.message || '发送图片失败', { possiblySent: err.possiblySent !== false, driverError: err.code !== 'NO_IMAGE_API' });
  }
}

/** 查号码时拿到的 lid（{ phone, lid, exists }，lid 可能为空）：扩展存进 lid_map，以后 @lid 对话据此认出号码。 */
export function onLid(callback) {
  listeners.lid.add(callback);
  return () => listeners.lid.delete(callback);
}

/** 补查一批号码的 lid：返回 [{ phone, lid }]。每个号码之间停 1 秒，最多 30 个。 */
export async function resolveLids(phones) {
  return call('resolveLids', { phones }, { timeout: 120_000 });
}

export function onIncomingMessage(callback) {
  listeners.incoming.add(callback);
  call('subscribeIncoming').catch((err) => console.warn('[建联助手:wa-js] 订阅新消息失败', err?.message || err));
  return () => listeners.incoming.delete(callback);
}

// ---------- 各阶段用到的辅助方法 ----------

/**
 * 断点续发核对：这个对话里自己发出的最近 50 条消息中是否有 texts 之一。
 * 返回 { ok: true, found, text } 或 { ok: false, reason, driverError }。
 */
export async function findSentMessage(phone, texts, { imageSince = 0 } = {}) {
  let res;
  try {
    res = await call('recentOutgoing', { phone, count: 50 });
  } catch (err) {
    return { ok: false, reason: `${REASON.CHECK_FAILED}：${err.message}`, driverError: true };
  }
  if (!res.registered) return { ok: false, reason: REASON.NOT_REGISTERED };
  const hit = res.bodies.slice().reverse().find((body) => matchesAnyText(body, texts));
  if (hit) return { ok: true, found: true, text: hit };
  // 只有图片的话术（v0.18.1）：开始发送之后我发出过图片，就算已经发出（宁可少发，不重复发）
  if (imageSince && (res.images || []).some((at) => at >= imageSince - 5000)) return { ok: true, found: true, text: '', image: true };
  return { ok: true, found: false };
}

/** 人工模式：打开对话并把开场白填进输入框。 */
export async function openAndFill(phone, text) {
  try {
    await call('openAndFill', { phone, text });
  } catch (err) {
    if (err.code === 'NOT_REGISTERED') throw new DriverError(REASON.NOT_REGISTERED);
    throw new DriverError(REASON.FILL_FAILED, { possiblySent: false, driverError: true });
  }
}

/** 打开这个号码的对话（不刷新页面，不填内容）。 */
export async function openChat(phone) {
  await call('openChat', { phone }, { timeout: 20_000 });
}

/** 人工模式：等用户在这个对话里发出新消息并已发出（最多 30 分钟，可通过 signal 取消）。 */
export async function waitForOutgoing(phone, { signal } = {}) {
  try {
    const res = await call('waitOutgoing', { phone, timeoutMs: MANUAL_WAIT_MS }, { timeout: MANUAL_WAIT_MS + 15_000, signal });
    return { text: res.text, matched: true };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    if (err.code === 'MANUAL_TIMEOUT') throw new DriverError(REASON.MANUAL_TIMEOUT);
    throw new DriverError(err.message, { possiblySent: true, driverError: !err.possiblySent });
  }
}
