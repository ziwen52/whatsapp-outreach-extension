// 注入 web.whatsapp.com 的内容脚本入口。
// 内容脚本不能用静态 import，这里通过动态 import 加载 selectors.js / whatsapp-driver.js（ES module）。
// 职责：页面加载后向后台询问是否有待继续的任务，按任务阶段执行并回报：
// - checking：断点续发前核对聊天记录里是否已有这条消息 → content:checked
// - opening：等待对话打开并填好内容 → content:opened；后台回复 action：
//     'click' 自动点击发送（批次半自动 / 全自动），'wait' 等用户按回车（人工确认）
//   → 确认发出后 content:sent；失败 content:failed（possiblySent 表示可能已经发出）
(() => {
  if (window.__waOutreachLoaded) return;
  window.__waOutreachLoaded = true;

  // 尽早记下地址：WhatsApp 加载后会把 /send?phone=... 改成 /，后台据此判断这是不是刚跳转过来的页面。
  const initialUrl = location.href;
  let driverPromise = null;
  let controller = null;

  const loadDriver = () => (driverPromise ??= import(chrome.runtime.getURL('content/whatsapp-driver.js')));

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      console.warn('[建联助手:页面] 与后台通信失败：', err?.message || err);
      return null;
    }
  }

  function cancelCurrent() {
    controller?.abort();
    controller = null;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'wa:open':
        cancelCurrent();
        sendResponse({ ok: true });
        // 先回复后台，再跳转（跳转会结束本脚本）。
        loadDriver().then((d) => setTimeout(() => d.openChat(msg.phone, msg.text || ''), 50));
        return false;
      case 'wa:cancel':
        cancelCurrent();
        sendResponse({ ok: true });
        return false;
      case 'wa:checkSelectors':
        loadDriver()
          .then((d) => sendResponse({ ok: true, report: d.checkSelectors() }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
      default:
        return false;
    }
  });

  const isAbort = (err) => err?.name === 'AbortError';

  async function runCheck(driver, task, signal) {
    let result;
    try {
      result = await driver.checkAlreadySent(task.checkTexts || [], { signal });
    } catch (err) {
      if (isAbort(err)) return;
      result = { ok: false, reason: err.message };
    }
    await send({ type: 'content:checked', recordId: task.recordId, ...result });
  }

  async function runSend(driver, task, signal) {
    let result;
    try {
      result = await driver.waitForChatResult(task.text, { signal });
    } catch (err) {
      if (isAbort(err)) return;
      result = { ok: false, reason: err.message };
    }
    const { before, ...report } = result;
    const reply = await send({ type: 'content:opened', recordId: task.recordId, ...report });
    if (!result.ok || !reply?.ok || signal.aborted) return;

    const auto = reply.action === 'click';
    if (!auto && reply.action !== 'wait') return;

    if (auto) {
      try {
        await driver.clickSend({ signal });
      } catch (err) {
        if (isAbort(err)) return;
        // 没找到发送按钮 = 一定没发出，后台可以安全重试。
        await send({ type: 'content:failed', recordId: task.recordId, reason: err.message, possiblySent: false });
        return;
      }
    }
    try {
      const sent = await driver.detectSent({
        expectedText: task.text,
        before,
        signal,
        appearTimeout: auto ? driver.APPEAR_TIMEOUT_MS : Infinity,
      });
      await send({ type: 'content:sent', recordId: task.recordId, text: sent.text, matched: sent.matched });
    } catch (err) {
      if (isAbort(err)) return;
      // 已点击发送或用户已按回车，但没能确认：可能已经发出，后台会先核对再决定。
      await send({ type: 'content:failed', recordId: task.recordId, reason: err.message, possiblySent: true });
    }
  }

  async function runTask(driver, task) {
    cancelCurrent();
    controller = new AbortController();
    const { signal } = controller;
    if (task.stage === 'checking') await runCheck(driver, task, signal);
    else await runSend(driver, task, signal);
  }

  async function main() {
    const res = await send({ type: 'content:ready', url: initialUrl });
    if (!res?.ok || !res.task) return;
    const driver = await loadDriver();
    if (res.navigate) {
      driver.openChat(res.task.phone, res.task.stage === 'checking' ? '' : res.task.text);
      return;
    }
    await runTask(driver, res.task);
  }

  main();
})();
