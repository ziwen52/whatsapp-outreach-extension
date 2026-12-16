// 后台 service worker（ES module）：打开侧边栏、转发消息给发送队列、响应闹钟、按需注入 wa-js。
// 所有状态都在 storage 里，这里不保存任何内存状态，service worker 随时被回收也没关系。
import { createLogger, installGlobalErrorHandlers, appendEntries } from '../shared/logger.js';
import * as queue from './queue.js';
import { ALARM_NEXT, ALARM_WATCHDOG } from './scheduler.js';
import { injectWajs } from './injector.js';
import * as autoreply from './autoreply.js';
import * as coop from './coop.js';
import * as ai from './ai.js';
import * as aiReply from './ai-reply.js';
import * as historyScan from './history-scan.js';
import * as repair from './repair.js';
import { stageInfo } from '../datasource/schema.js';
import { migrateV014, migrateV015, migrateV018, migrateV0182 } from './migrate.js';
import { handleRpc as feishuRpc, setColumnsNotifier } from '../datasource/feishu-sheet.js';
import { ensureColumns as ensureFeishuColumns } from '../datasource/index.js';
import { KEYS, update, getSettings, saveSettings, DEFAULT_SETTINGS, onKeyChanged } from '../shared/storage.js';
import { asPhone } from '../shared/phone.js';
import { ensureScriptLibrary } from '../shared/scripts.js';
import { templateLibrary, libraryToSettings } from '../shared/template.js';
import { pruneBySettings } from '../shared/events.js';
import { withTimeout } from '../content/drivers/common.js';

const log = createLogger('后台');
installGlobalErrorHandlers('后台');

// 点击扩展图标时打开侧边栏。每次 service worker 启动都设置一次，保证生效。
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => log.error('设置侧边栏行为失败', err));

// 每 10 分钟检查一次到期的跟进（chrome.alarms，service worker 被回收也会唤醒）
const ALARM_FOLLOWUP = 'wa-outreach:followup-check';
chrome.alarms.get(ALARM_FOLLOWUP).then((a) => {
  if (!a) chrome.alarms.create(ALARM_FOLLOWUP, { periodInMinutes: 10, delayInMinutes: 1 });
});

// 每 30 分钟检查一次下单后该问收货的达人（v0.15.0）
chrome.alarms.get(coop.ALARM_RECEIPT).then((a) => {
  if (!a) chrome.alarms.create(coop.ALARM_RECEIPT, { periodInMinutes: 30, delayInMinutes: 3 });
});

// 每天清理一次超过保留天数的发送日志
const ALARM_PRUNE = 'wa-outreach:events-prune';
chrome.alarms.get(ALARM_PRUNE).then((a) => {
  if (!a) chrome.alarms.create(ALARM_PRUNE, { periodInMinutes: 24 * 60, delayInMinutes: 2 });
});

/** 旧版本的话术没有 ID：按顺序分配并保存（只做一次；之后编辑文字不改 ID）。 */
async function ensureTemplateIds() {
  if (Array.isArray((await chrome.storage.local.get(KEYS.SETTINGS))[KEYS.SETTINGS]?.openers)) return; // 已分配过，不重写（避免无谓的设置变更通知）
  const changed = await update(KEYS.SETTINGS, {}, (cur) => {
    if (Array.isArray(cur.openers)) return { value: cur, result: false };
    const lib = templateLibrary({ ...DEFAULT_SETTINGS, ...cur });
    return { value: { ...cur, ...libraryToSettings(lib) }, result: true };
  });
  if (changed) log.info('已为现有的开场白和跟进话术分配话术 ID');
}
// 先给旧话术分配 ID，再迁移成话术库（v0.10.0：开场白、跟进话术、自动回复规则都进话术库，保留原 ID）
ensureTemplateIds()
  .then(() => ensureScriptLibrary(getSettings, saveSettings))
  .then((migrated) => migrated && log.info('已把开场白、跟进话术和自动回复规则迁移到话术库（ID 不变）'))
  // v0.14.0：清掉删除的设置和状态，删掉的用途的话术改为「参考素材」
  .then(() => migrateV014())
  .catch((err) => log.error('迁移话术库失败', err))
  // v0.15.0：旧合作阶段写回成新流程（先备份旧值；飞书表格写不进去的下次启动再试）
  .then(() => migrateV015())
  .catch((err) => log.error('v0.15.0 升级迁移失败', err))
  // v0.18.0：删掉的审核阶段写回收集资料 + 三项资料的审核状态（先备份）
  .then(() => migrateV018())
  .catch((err) => log.error('v0.18.0 升级迁移失败', err))
  // v0.18.2：AI 测试用例去掉意向（设置里的意向选项已由 migrateV014 按 REMOVED_SETTINGS 清掉）
  .then(() => migrateV0182())
  .catch((err) => log.error('v0.18.2 升级迁移失败', err))
  // v0.18.2：飞书表格自动补齐缺少的列（本地数据表直接跳过；失败只记结果，不影响其他功能）
  .then(() => ensureFeishuColumns('启动'));

setColumnsNotifier((key, title, message) => coop.notify(key, title, message));

// v0.18.0：接着做没做完的批量任务
historyScan.resumeBatch().catch((err) => log.error('继续批量任务失败', err));

// v0.18.0 可能漏回的消息：合作阶段改成 AI 负责的阶段（任何页面改的都会写 coop_state.stageAt）、号码移出黑名单 →
// 最后一条是达人发的、还没回，2 分钟后让 AI 看一下（人工跟进结束在 coop.resumeTakeover 里）。
// 只看从人工讲解、结束状态等改回来的（之前没有记录的——第一次发出开场白、确认补判——不算）
const aiStage = (st) => stageInfo(st)?.talker === 'ai' && !stageInfo(st)?.end;
onKeyChanged(KEYS.COOP_STATE, (now, before) => {
  const a = now?.stageAt || {};
  const b = before?.stageAt || {};
  for (const phone of Object.keys(a)) {
    if (a[phone]?.at === b[phone]?.at) continue;
    if (b[phone]?.stage && aiStage(a[phone]?.stage) && !aiStage(b[phone].stage)) aiReply.checkMissed(phone, `合作阶段改成「${a[phone].stage}」`).catch((err) => log.error(err));
  }
});
onKeyChanged(KEYS.BLACKLIST, (now, before) => {
  for (const phone of Object.keys(before || {})) if (!(now || {})[phone]) aiReply.checkMissed(phone, '移出黑名单').catch((err) => log.error(err));
});

chrome.runtime.onInstalled.addListener((details) => {
  log.info('扩展已安装或更新：', details.reason);
});

chrome.runtime.onStartup.addListener(() => {
  queue.onBrowserStartup().catch((err) => log.error(err));
});

// 点桌面通知：切到 WhatsApp 网页版
chrome.notifications?.onClicked.addListener((id) => coop.onNotificationClicked(id).catch((err) => log.error(err)));

chrome.tabs.onRemoved.addListener((tabId) => {
  queue.onTabRemoved(tabId).catch((err) => log.error(err));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NEXT) queue.tick().catch((err) => log.error(err));
  else if (alarm.name === ALARM_WATCHDOG) queue.onWatchdog().catch((err) => log.error(err));
  else if (alarm.name === autoreply.ALARM_AUTOREPLY) autoreply.processDue().catch((err) => log.error(err));
  else if (alarm.name === ALARM_FOLLOWUP) queue.followUpCheck().catch((err) => log.error(err));
  else if (alarm.name === ALARM_PRUNE) pruneBySettings().catch((err) => log.error(err));
  else if (alarm.name === coop.ALARM_RECEIPT) {
    coop.receiptCheck().catch((err) => log.error(err));
    coop.revisitCheck().catch((err) => log.error(err));
    coop.takeoverSweep().catch((err) => log.error(err));
    aiReply.sweepDrafts().catch((err) => log.error(err));
  }
  else if (alarm.name === aiReply.ALARM_AI) aiReply.runDue().catch((err) => log.error(err));
});

const handlers = {
  // 侧边栏
  'run:getState': () => queue.getRunState(),
  'run:start': () => queue.start(),
  'run:resume': () => queue.resume(),
  'run:skip': () => queue.skip(),
  'run:stop': () => queue.stop(),
  'run:clearBlock': () => queue.clearBlock(),
  'run:dismissNotice': () => queue.dismissDriverNotice(),
  'autoreply:getState': () => autoreply.getAutoReplyState(),
  // 飞书数据源：扩展页面的调用转到后台执行（所有飞书请求都在后台发出）
  'ds:feishu': async (msg) => ({ result: await feishuRpc(msg.method, msg.args) }),
  // WhatsApp 页面的内容脚本
  'content:ready': async (msg, sender) => {
    const res = await queue.onContentReady(sender.tab?.id, msg.url);
    const { sendDriver } = await getSettings();
    return { ...res, driver: sendDriver };
  },
  'content:injectWajs': (msg, sender) => injectWajs(sender.tab?.id),
  'content:driverInitFailed': (msg, sender) => queue.onDriverInitFailed(sender.tab?.id, msg),
  'content:streamMode': async (msg, sender) => {
    await queue.onStreamMode(sender.tab?.id, msg);
    if ((await queue.getRunState()).blocked) await autoreply.clearPending('账号状态异常，已停止自动回复');
    return {};
  },
  'content:incoming': (msg, sender) => autoreply.onIncoming(sender.tab?.id, msg),
  'content:outgoing': (msg, sender) => autoreply.onOutgoing(sender.tab?.id, msg),
  'content:lid': (msg, sender) => autoreply.onLid(sender.tab?.id, msg),
  'content:listen': (msg, sender) => autoreply.onListen(sender.tab?.id, msg),
  'coop:linkLid': (msg) => autoreply.linkLid(msg),
  'coop:ignoreUnknown': (msg) => autoreply.ignoreUnknown(msg),
  // 侧边栏 / 数据表：撤销最近动作、待我审核、问收货、选新值、跳到聊天、结束人工跟进
  'coop:undo': (msg) => coop.undoAction(msg.id),
  'coop:review': (msg) => coop.reviewAction({ phone: msg.phone, item: msg.item, action: msg.action, reason: msg.reason, policy: msg.policy }),
  'coop:startExplain': (msg) => coop.startExplain({ phone: asPhone(msg.phone), force: Boolean(msg.force) }),
  // v0.18.0：扫描聊天历史、批量任务、AI 补判、让 AI 现在看一下
  'history:scan': (msg) => historyScan.scanIfDue(asPhone(msg.phone)),
  'history:scanNow': (msg) => historyScan.scanPhone(asPhone(msg.phone), { force: true }),
  'batch:get': async () => ({ job: await historyScan.getJob() }),
  'repair:fakeReplies': () => repair.listFakeReplies(),
  'repair:fakeRepliesApply': (msg) => repair.repairFakeReplies({ ids: Array.isArray(msg.ids) ? msg.ids.map(String) : [] }),
  'batch:estimate': (msg) => historyScan.estimate(String(msg.kind || '')),
  'batch:start': (msg) => historyScan.startBatch({ kind: String(msg.kind || ''), phones: Array.isArray(msg.phones) ? msg.phones.map(asPhone).filter(Boolean) : null }),
  'batch:stop': () => historyScan.stopBatch(),
  'batch:clear': () => historyScan.clearBatch(),
  'ai:now': (msg) => aiReply.aiNow(asPhone(msg.phone)),
  // v0.18.1：让 AI 写一条（带我的临时指令）、给 AI 的备注
  'ai:instruct': (msg) => aiReply.runInstruction({ phone: asPhone(msg.phone), instruction: String(msg.instruction ?? ''), chatId: String(msg.chatId || '') }),
  'ai:getNote': async (msg) => ({ note: await autoreply.getAiNote(asPhone(msg.phone)) }),
  'ai:setNote': async (msg) => ({ note: await autoreply.setAiNote(asPhone(msg.phone), String(msg.note ?? '')) }),
  'ai:inits': async () => ({ items: await aiReply.listInits() }),
  'ai:runInit': async (msg) => aiReply.runInit(asPhone(msg.phone), { manual: true }),
  'ai:confirmInit': (msg) => aiReply.confirmInit({ phone: asPhone(msg.phone), id: String(msg.id || ''), chosen: Array.isArray(msg.chosen) ? msg.chosen.map(String) : [], send: Boolean(msg.send), text: String(msg.text ?? ''), imageIds: Array.isArray(msg.imageIds) ? msg.imageIds.map(String) : [] }),
  'ai:ignoreInit': (msg) => aiReply.ignoreInit({ phone: asPhone(msg.phone), id: String(msg.id || '') }),
  'coop:receiptAsked': (msg) => coop.receiptAsked(msg.phone),
  'coop:chooseValue': (msg) => autoreply.chooseValue({ phone: msg.phone, column: msg.column, use: Boolean(msg.use) }),
  'coop:openChat': async (msg) => coop.openChat(String(msg.phone || ''), { busy: Boolean((await queue.getRunState()).current) }),
  'coop:resume': (msg) => coop.resumeTakeover(msg.phone),
  // AI（所有 AI 请求只在后台发出）：设置页测试连接
  'ai:test': () => ai.testConnection(),
  // 设置页「AI 规则」：测试对话框、测试用例、AI 日志（v0.16.0）。测试里的配置问题返回 error，不当成插件出错
  'ai:runTest': async (msg) => {
    try {
      return { result: await aiReply.runTest(msg) };
    } catch (err) {
      return { error: err.message };
    }
  },
  'ai:loadCurrentChat': async () => {
    try {
      return { chat: await aiReply.loadCurrentChat() };
    } catch (err) {
      return { error: err.message };
    }
  },
  'ai:getLog': async () => ({ items: await aiReply.getAiLog() }),
  'ai:clearLog': () => aiReply.clearAiLog(),
  'ai:latest': async (msg) => ({ latest: await aiReply.latestFor(asPhone(msg.phone)) }),
  'ai:status': async (msg) => ({ status: await aiReply.statusFor(asPhone(msg.phone), msg.record || null) }),
  'ai:drafts': async () => ({ drafts: await aiReply.listDrafts() }),
  'ai:sendDraft': (msg) => aiReply.sendDraft({ phone: asPhone(msg.phone), id: String(msg.id || ''), text: String(msg.text ?? ''), imageIds: Array.isArray(msg.imageIds) ? msg.imageIds.map(String) : [], chosen: Array.isArray(msg.chosen) ? msg.chosen.map(String) : [], retry: Boolean(msg.retry) }),
  'ai:confirmSent': (msg) => aiReply.confirmSent({ phone: asPhone(msg.phone), id: String(msg.id || '') }),
  'ai:applyDraft': (msg) => aiReply.applyDraft({ phone: asPhone(msg.phone), id: String(msg.id || ''), chosen: Array.isArray(msg.chosen) ? msg.chosen.map(String) : [] }),
  'ai:regenerate': (msg) => aiReply.regenerateDraft({ phone: asPhone(msg.phone), id: String(msg.id || '') }),
  'ai:discardDraft': (msg) => aiReply.discardDraft({ phone: asPhone(msg.phone), id: String(msg.id || ''), reason: String(msg.reason ?? '').slice(0, 200) }),
  'ai:dismissHandoff': (msg) => aiReply.dismissHandoff({ phone: asPhone(msg.phone), id: String(msg.id || '') }),
  'coop:revisitDone': (msg) => coop.revisitDone(asPhone(msg.phone)),
  'ai:getTests': async () => ({ items: await aiReply.getTests() }),
  'ai:saveTest': async (msg) => ({ item: await aiReply.saveTest(msg.test) }),
  'ai:deleteTest': (msg) => aiReply.deleteTest(String(msg.id || '')),
  // WhatsApp 页面的日志（内容脚本不能直接写存储，交给后台写入）
  'log:add': (msg) => {
    appendEntries((msg.entries || []).slice(0, 50).map((e) => ({ ...e, scope: `页面:${e.scope || ''}` })));
    return {};
  },
  'content:checked': (msg, sender) => queue.onContentChecked(sender.tab?.id, msg),
  'content:followupChecked': (msg, sender) => queue.onContentFollowupChecked(sender.tab?.id, msg),
  // 侧边栏：当前打开的 WhatsApp 对话是哪个号码（显示这位客户的阶段）
  'chat:current': async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
    if (!tab) return { open: false, phone: '', name: '' };
    const { sendDriver } = await getSettings();
    const res = await withTimeout(chrome.tabs.sendMessage(tab.id, { type: 'wa:currentChat', driver: sendDriver }), 10_000, 'WhatsApp 页面没有响应').catch(
      () => null,
    );
    // 不是纯数字的号码（例如页面返回了对象）当作没认出来，侧边栏改按名字匹配，不会提示添加错误号码
    return { open: true, phone: asPhone(res?.phone), name: typeof res?.name === 'string' ? res.name : '' };
  },
  // 数据表页面：实时读取某位客户最近的聊天（不缓存）
  'chat:recent': async (msg) => {
    const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
    if (!tab) throw new Error('没有打开 WhatsApp 网页版');
    const { sendDriver } = await getSettings();
    const res = await withTimeout(
      chrome.tabs.sendMessage(tab.id, { type: 'wa:recentMessages', phone: msg.phone, limit: msg.limit || 20, driver: sendDriver }),
      60_000,
      'WhatsApp 页面 60 秒没有响应',
    );
    if (!res?.ok) throw new Error(res?.error || '读取聊天记录失败');
    return { messages: res.messages, driver: sendDriver };
  },
  // 「待我审核」资料卡片：对方最近的消息（实时读，不缓存、不写日志）。读不到时返回 error，不当成错误提示
  'coop:recentMessages': async (msg) => {
    try {
      return await handlers['chat:recent'](msg);
    } catch (err) {
      return { messages: [], error: err.message };
    }
  },
  'content:opened': (msg, sender) => queue.onContentOpened(sender.tab?.id, msg),
  'content:sent': (msg, sender) => queue.onContentSent(sender.tab?.id, msg),
  'content:failed': (msg, sender) => queue.onContentFailed(sender.tab?.id, msg),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (result) => sendResponse({ ok: true, ...result }),
      (err) => {
        log.error(`处理消息 ${msg.type} 失败`, err);
        sendResponse({ ok: false, error: err.message });
      },
    );
  return true; // 异步回复
});
