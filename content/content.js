// 注入 web.whatsapp.com 的内容脚本入口。
// 内容脚本不能用静态 import，这里通过动态 import 加载 selectors.js / whatsapp-driver.js（ES module）。
// 职责：页面加载后向后台询问是否有待继续的任务；按后台指令打开对话、等待用户发送、回报结果。
// 本阶段只做人工确认模式，不会自动点击发送。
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
        loadDriver().then((d) => setTimeout(() => d.openChat(msg.phone, msg.text), 50));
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

  async function runTask(driver, task) {
    cancelCurrent();
    controller = new AbortController();
    const { signal } = controller;

    let result;
    try {
      result = await driver.waitForChatResult(task.text, { signal });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      result = { ok: false, reason: err.message };
    }
    const { before, ...report } = result;
    await send({ type: 'content:opened', recordId: task.recordId, ...report });
    if (!result.ok || signal.aborted) return;

    try {
      const sent = await driver.detectSent({ expectedText: task.text, before, signal });
      await send({ type: 'content:sent', recordId: task.recordId, text: sent.text, matched: sent.matched });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      await send({ type: 'content:failed', recordId: task.recordId, reason: err.message });
    }
  }

  async function main() {
    const res = await send({ type: 'content:ready', url: initialUrl });
    if (!res?.ok || !res.task) return;
    const driver = await loadDriver();
    if (res.navigate) {
      driver.openChat(res.task.phone, res.task.text);
      return;
    }
    await runTask(driver, res.task);
  }

  main();
})();
