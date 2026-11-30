// 后台 service worker（ES module）。
// 阶段 1：只负责让点击工具栏图标时打开侧边栏。发送队列与调度在后续阶段实现。
import { createLogger } from '../shared/logger.js';
import './queue.js';
import './scheduler.js';

const log = createLogger('后台');

// 点击扩展图标时打开侧边栏。每次 service worker 启动都设置一次，保证生效。
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => log.error('设置侧边栏行为失败', err));

chrome.runtime.onInstalled.addListener((details) => {
  log.info('扩展已安装或更新：', details.reason);
});
