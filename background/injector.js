// 把 wa-js（vendor/wppconnect-wa.js）和桥接脚本（content/drivers/wajs-bridge.js）注入 WhatsApp Web 页面。
// 用 chrome.scripting.executeScript 的 world: 'MAIN'，脚本都随插件打包，不从网上加载。
import { createLogger } from '../shared/logger.js';

const log = createLogger('注入');

/**
 * 注入前写入 window.WPPConfig（wa-js 加载时读取）：
 * - disableGoogleAnalytics：关闭 wa-js 默认开启的 Google Analytics 统计上报；
 * - linkPreviewApiServers: []：不把消息里的链接发给 wa-js 默认的第三方链接预览服务器；
 * - poweredBy / deviceName：不修改设备名称、不附加标识。
 */
export const WPP_CONFIG = Object.freeze({
  disableGoogleAnalytics: true,
  googleAnalyticsId: null,
  linkPreviewApiServers: [],
  poweredBy: null,
  deviceName: false,
});

const FILES = Object.freeze({ wajs: 'vendor/wppconnect-wa.js', bridge: 'content/drivers/wajs-bridge.js' });

async function runInMain(tabId, details) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', ...details });
  return res?.result;
}

/** 注入 wa-js 和桥接脚本（已注入则跳过）。返回 { injected: 是否本次新注入 }。 */
export async function injectWajs(tabId) {
  if (!tabId) throw new Error('找不到 WhatsApp 标签页');
  const present = await runInMain(tabId, {
    func: () => ({ wpp: Boolean(window.WPP), bridge: Boolean(window.__waOutreachBridge) }),
  });
  if (!present.wpp) {
    await runInMain(tabId, {
      func: (config) => {
        window.WPPConfig = Object.assign({}, window.WPPConfig, config);
      },
      args: [WPP_CONFIG],
    });
    await runInMain(tabId, { files: [FILES.wajs] });
  }
  if (!present.bridge) await runInMain(tabId, { files: [FILES.bridge] });
  if (!present.wpp || !present.bridge) log.step('注入 wa-js', { result: `wa-js ${present.wpp ? '已存在' : '已注入'}，桥接脚本${present.bridge ? '已存在' : '已注入'}` });
  return { injected: !present.wpp || !present.bridge };
}
