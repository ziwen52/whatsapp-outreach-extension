// 侧边栏：显示待发送数量，提供「打开数据表」入口。
import * as ds from '../datasource/index.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
const countEl = document.getElementById('pendingCount');

async function refreshCount() {
  try {
    const pending = await ds.listPending();
    countEl.textContent = String(pending.length);
  } catch (err) {
    log.error(err);
    countEl.textContent = '—';
  }
}

/** 打开数据表；已经打开过就切换到那个标签页，避免开很多个。 */
async function openDataPage() {
  const url = chrome.runtime.getURL('data/data.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

document.getElementById('btnOpenData').addEventListener('click', () => {
  openDataPage().catch((err) => log.error('打开数据表失败', err));
});
document.getElementById('btnOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());

ds.onChange(refreshCount);
refreshCount();
