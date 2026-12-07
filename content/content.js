// 注入 web.whatsapp.com 的内容脚本入口。
// 内容脚本不能用静态 import，这里通过动态 import 加载 selectors.js 和 drivers/*.js（ES module）。
//
// 职责：页面加载后向后台询问是否有待继续的任务，按任务的驱动（task.driver）和阶段执行并回报：
// - checking：断点续发前核对聊天记录里是否已有这条消息 → content:checked
// - opening：打开对话（DOM：等 /send 链接打开并填好；wa-js：查号码是否注册）→ content:opened，
//   后台回复 action：'click' 自动发送（批次半自动 / 全自动），'wait' 等用户按回车（人工确认）
//   → 确认发出后 content:sent；失败 content:failed（possiblySent 表示可能已经发出）
// 所有回报都可能带 driverError（wa-js 驱动自身出错，后台据此决定是否自动切回 DOM）。
// 另外：监听对方发来的新消息 → content:incoming（回复识别、自动回复）；按后台指示发送自动回复（wa:reply）。
// - followup_check：自动跟进前，实时读取聊天记录，确认上次发送之后对方有没有回复 → content:followupChecked
// - wa:recentMessages：数据表页面查看某位客户最近的聊天（实时读取，不缓存）
(() => {
  if (window.__waOutreachLoaded) return;
  window.__waOutreachLoaded = true;

  // 尽早记下地址：WhatsApp 加载后会把 /send?phone=... 改成 /，后台据此判断这是不是刚跳转过来的页面。
  const initialUrl = location.href;
  const modules = {};
  let controller = null;
  let streamWatch = null;

  const load = (path) => (modules[path] ??= import(chrome.runtime.getURL(path)));
  const loadDriver = (name) => load(name === 'wajs' ? 'content/drivers/wajs-driver.js' : 'content/drivers/dom-driver.js');
  const isAbort = (err) => err?.name === 'AbortError';

  async function send(message) {
    try {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('后台 3 分钟没有响应')), 180_000);
      });
      return await Promise.race([chrome.runtime.sendMessage(message), timeout]).finally(() => clearTimeout(timer));
    } catch (err) {
      console.warn('[建联助手:页面] 与后台通信失败：', err?.message || err);
      return null;
    }
  }

  /** 写日志：内容脚本不能直接写存储，交给后台（号码由后台只保留后四位）。 */
  function report(level, action, result = '', phone = '') {
    const text = result instanceof Error ? result.message : String(result ?? '');
    chrome.runtime
      .sendMessage({ type: 'log:add', entries: [{ level, scope: 'WhatsApp', action, result: text, phone }] })
      .catch(() => {});
  }

  // 本扩展脚本里未捕获的异常 / 未处理的 Promise 错误：写日志（后台会在侧边栏提示）。
  const ownScript = (text) => String(text || '').includes(chrome.runtime.getURL(''));
  window.addEventListener('error', (event) => {
    if (ownScript(event.filename) || ownScript(event.error?.stack)) report('error', '页面脚本未捕获的异常', event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    if (ownScript(event.reason?.stack)) report('error', '页面脚本未处理的异步错误', event.reason);
  });

  function cancelCurrent() {
    controller?.abort();
    controller = null;
  }

  /** wa-js：开始监听连接状态（封禁检测）和所有对话的新消息，只做一次。 */
  async function watchStreamMode() {
    if (streamWatch) return streamWatch;
    streamWatch = (async () => {
      const wajs = await loadDriver('wajs');
      wajs.onStreamMode(({ mode }) => send({ type: 'content:streamMode', mode }));
      const res = await wajs.init();
      if (!res.ok) {
        streamWatch = null;
        await send({ type: 'content:driverInitFailed', reason: res.reason });
        return res;
      }
      wajs.onIncomingMessage((m) => send({ type: 'content:incoming', driver: 'wajs', ...m }));
      wajs.onOutgoingMessage((m) => send({ type: 'content:outgoing', driver: 'wajs', ...m }));
      return res;
    })();
    return streamWatch;
  }

  /** DOM：只能监听当前打开的对话，另外报告聊天列表的未读对话数量。 */
  let domWatching = false;
  async function watchDomIncoming() {
    if (domWatching) return;
    domWatching = true;
    const dom = await loadDriver('dom');
    report('info', '开始监听新消息', 'DOM 驱动：只能看到当前打开的对话');
    dom.onIncomingMessage((m) => send({ type: 'content:incoming', driver: 'dom', ...m }));
    dom.onOutgoingMessage((m) => send({ type: 'content:outgoing', driver: 'dom', ...m }));
    dom.onUnreadChange((count) => send({ type: 'content:domUnread', count }));
  }

  /** 发送一条自动回复，返回 { ok, text } 或 { ok: false, error, possiblySent }。 */
  async function sendReply({ phone, chatId, text, driver }) {
    try {
      let sent;
      if (driver === 'wajs') {
        const wajs = await loadDriver('wajs');
        const init = await wajs.init();
        if (!init.ok) return { ok: false, error: init.reason, possiblySent: false };
        sent = await wajs.sendText(phone, text, { chatId });
      } else {
        const dom = await loadDriver('dom');
        sent = await dom.replyInOpenChat(phone, text);
      }
      return { ok: true, text: sent.text };
    } catch (err) {
      if (!err?.message) report('error', '发送自动回复出错', err, phone);
      return { ok: false, error: err?.message || String(err), possiblySent: Boolean(err?.possiblySent) };
    }
  }

  /** 自动回复的图片（只有 wa-js 驱动能发）。返回 { ok } 或 { ok: false, error, possiblySent }。 */
  async function sendImageReply({ phone, chatId, image, caption, driver }) {
    try {
      if (driver !== 'wajs') {
        const dom = await loadDriver('dom');
        await dom.sendImage();
      }
      const wajs = await loadDriver('wajs');
      const init = await wajs.init();
      if (!init.ok) return { ok: false, error: init.reason, possiblySent: false };
      await wajs.sendImage(phone, image, caption, { chatId });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), possiblySent: Boolean(err?.possiblySent) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'wa:open': // DOM 驱动：跳转到 /send 链接（会刷新页面）
        cancelCurrent();
        sendResponse({ ok: true });
        loadDriver('dom').then((d) => setTimeout(() => d.openChat(msg.phone, msg.text || ''), 50));
        return false;
      case 'wa:run': // wa-js 驱动：不刷新页面，直接执行任务
        cancelCurrent();
        sendResponse({ ok: true });
        runTask(msg.task);
        return false;
      case 'wa:reply':
        sendReply(msg).then(sendResponse);
        return true;
      case 'wa:sendImage':
        sendImageReply(msg).then(sendResponse);
        return true;
      case 'wa:currentChat':
        currentChat(msg).then(sendResponse);
        return true;
      case 'wa:recentMessages':
        readRecent(msg).then(sendResponse);
        return true;
      case 'wa:cancel':
        cancelCurrent();
        sendResponse({ ok: true });
        return false;
      case 'wa:checkSelectors':
        checkPage(msg.driver)
          .then((result) => sendResponse({ ok: true, ...result }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
      default:
        return false;
    }
  });

  async function checkPage(driverName) {
    const dom = await loadDriver('dom');
    const result = { report: dom.checkSelectors(), diagnosis: dom.diagnoseMessages() };
    if (driverName === 'wajs') {
      const wajs = await loadDriver('wajs');
      await watchStreamMode();
      result.wajs = await wajs.getStatus();
    }
    return result;
  }

  /** 读取某位客户最近的聊天（数据表页面查看用）。 */
  /** 当前打开的对话（侧边栏显示客户的意向和阶段）。wa-js 读不到时退回页面元素。 */
  async function currentChat({ driver }) {
    try {
      if (driver === 'wajs') {
        const wajs = await loadDriver('wajs');
        if ((await wajs.isReady().catch(() => false)) === true) {
          const chat = await wajs.getCurrentChat().catch(() => null);
          if (chat?.phone) return { ok: true, ...chat };
        }
      }
      const dom = await loadDriver('dom');
      return { ok: true, ...dom.getCurrentChat() };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function readRecent({ phone, limit = 20, driver }) {
    try {
      let messages;
      if (driver === 'wajs') {
        const wajs = await loadDriver('wajs');
        const init = await wajs.init();
        if (!init.ok) return { ok: false, error: init.reason };
        messages = await wajs.getRecentMessages(phone, limit);
      } else {
        const dom = await loadDriver('dom');
        messages = await dom.getRecentMessages(phone, limit);
      }
      return { ok: true, messages };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /** 自动跟进前的确认：上次发送之后对方有没有回复。读取失败时 ok: false（后台推迟，不发送）。 */
  async function runFollowupCheck(driverName, task, signal) {
    const report = (data) => send({ type: 'content:followupChecked', recordId: task.recordId, ...data });
    try {
      let result;
      if (driverName === 'wajs') {
        const wajs = await loadDriver('wajs');
        const init = await wajs.init({ signal });
        if (!init.ok) return report({ ok: false, reason: init.reason, driverError: true, driverInitFailed: true });
        result = await wajs.hasReplySince(task.phone, task.since);
      } else {
        const dom = await loadDriver('dom');
        const opened = await dom.openChatForReading({ signal });
        if (!opened.ok) return report(opened);
        dom.setCurrentChat(task.phone);
        // 回复后跟进：我最后一条消息之后（不管是不是插件发的）对方有没有发过消息
        result = await dom.hasReplySince(task.phone, task.since, { lastSentTexts: task.checkTexts || [], anyMine: task.kind === 'replyfollow' });
      }
      if (signal.aborted) return;
      const replies = result.replies.slice(-10).map((m) => ({ fromMe: false, at: m.at, type: m.type, text: String(m.text || '').slice(0, 500) }));
      await report({ ok: true, replied: replies.length > 0, replies });
    } catch (err) {
      if (isAbort(err)) return;
      await report({ ok: false, reason: err?.message || String(err), driverError: Boolean(err?.driverError) });
    }
  }

  // ---------- DOM 驱动 ----------

  async function runDomCheck(dom, task, signal) {
    let result;
    try {
      result = await dom.checkAlreadySent(task.checkTexts || [], { signal });
      if (result.ok) dom.setCurrentChat(task.phone);
    } catch (err) {
      if (isAbort(err)) return;
      result = { ok: false, reason: err.message };
    }
    await send({ type: 'content:checked', recordId: task.recordId, ...result });
  }

  async function runDomSend(dom, task, signal) {
    let result;
    try {
      result = await dom.waitForChatResult(task.text, { signal });
    } catch (err) {
      if (isAbort(err)) return;
      result = { ok: false, reason: err.message };
    }
    const { before, ...report } = result;
    if (result.ok) dom.setCurrentChat(task.phone);
    const reply = await send({ type: 'content:opened', recordId: task.recordId, ...report });
    if (!result.ok || !reply?.ok || signal.aborted) return;

    try {
      let sent;
      if (reply.action === 'click') sent = await dom.sendText(task.phone, task.text, { signal, before });
      else if (reply.action === 'wait') {
        // 人工确认：最多等 30 分钟，超时后后台会停止并保持「发送中」，下次开始先核对。
        sent = await dom.detectSent({ expectedText: task.text, before, signal, appearTimeoutReason: dom.REASON.MANUAL_TIMEOUT });
      }
      else return;
      await send({ type: 'content:sent', recordId: task.recordId, text: sent.text, matched: sent.matched, detectedBy: sent.detectedBy });
    } catch (err) {
      if (isAbort(err)) return;
      // 人工模式下 detectSent 失败（一直显示时钟）也可能已经发出。
      const possiblySent = err.possiblySent ?? true;
      await send({ type: 'content:failed', recordId: task.recordId, reason: err.message, possiblySent });
    }
  }

  // ---------- wa-js 驱动 ----------

  async function runWajs(wajs, task, signal) {
    const init = await wajs.init({ signal });
    if (!init.ok) {
      const report = { recordId: task.recordId, ok: false, reason: init.reason, driverError: true, driverInitFailed: true };
      await send({ type: task.stage === 'checking' ? 'content:checked' : 'content:opened', ...report });
      return;
    }

    if (task.stage === 'checking') {
      const result = await wajs.findSentMessage(task.phone, task.checkTexts || []);
      if (signal.aborted) return;
      await send({ type: 'content:checked', recordId: task.recordId, ...result });
      return;
    }

    const status = await wajs.checkNumber(task.phone);
    if (signal.aborted) return;
    if (status === 'not_registered') {
      await send({ type: 'content:opened', recordId: task.recordId, ok: false, reason: '号码未注册 WhatsApp' });
      return;
    }
    const reply = await send({ type: 'content:opened', recordId: task.recordId, ok: true });
    if (!reply?.ok || signal.aborted) return;

    try {
      let sent;
      if (reply.action === 'click') {
        sent = await wajs.sendText(task.phone, task.text, { signal });
      } else if (reply.action === 'wait') {
        // 先开始等待（记下已有消息），再打开对话并填好内容，等用户按回车。
        const waitCtl = new AbortController();
        signal.addEventListener('abort', () => waitCtl.abort(), { once: true });
        const waiting = wajs.waitForOutgoing(task.phone, { signal: waitCtl.signal });
        waiting.catch(() => {});
        try {
          await wajs.openAndFill(task.phone, task.text);
        } catch (err) {
          waitCtl.abort();
          throw err;
        }
        sent = await waiting;
      } else {
        return;
      }
      await send({ type: 'content:sent', recordId: task.recordId, text: sent.text, matched: sent.matched });
    } catch (err) {
      if (isAbort(err)) return;
      await send({
        type: 'content:failed',
        recordId: task.recordId,
        reason: err.message,
        possiblySent: err.possiblySent ?? true,
        driverError: Boolean(err.driverError),
      });
    }
  }

  async function runTask(task) {
    cancelCurrent();
    controller = new AbortController();
    const { signal } = controller;
    try {
      if (task.stage === 'followup_check') {
        await runFollowupCheck(task.driver, task, signal);
      } else if (task.driver === 'wajs') {
        await runWajs(await loadDriver('wajs'), task, signal);
      } else {
        const dom = await loadDriver('dom');
        if (task.stage === 'checking') await runDomCheck(dom, task, signal);
        else await runDomSend(dom, task, signal);
      }
    } catch (err) {
      if (!isAbort(err)) {
        console.error('[建联助手:页面] 执行任务出错', err);
        report('error', '执行任务出错', err, task.phone);
      }
    }
  }

  async function main() {
    const res = await send({ type: 'content:ready', url: initialUrl });
    if (!res?.ok) return;
    const watching = res.driver === 'wajs' ? watchStreamMode() : watchDomIncoming();
    watching.catch((err) => report('error', '启动消息监听出错', err));
    if (!res.task) return;
    if (res.navigate) {
      const dom = await loadDriver('dom');
      dom.openChat(res.task.phone, res.task.stage === 'checking' || res.task.stage === 'followup_check' ? '' : res.task.text);
      return;
    }
    await runTask(res.task);
  }

  main().catch((err) => {
    console.error('[建联助手:页面] 初始化出错', err);
    report('error', '页面脚本初始化出错', err);
  });
})();
