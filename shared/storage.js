// chrome.storage.local 的统一封装。
// - 所有写入都经过 withWriteLock 串行执行。锁优先使用 Web Locks API（navigator.locks），
//   它在同一扩展的所有页面和 service worker 之间共享，因此数据表页、侧边栏、后台同时写入也不会互相覆盖。
// - 注意：在 update() 的回调里不要再调用 set()/update()，否则会等待自己持有的锁而卡住。
// - 业务代码不要直接用本文件读写数据表记录，记录必须经过 datasource/index.js。

export const KEYS = Object.freeze({
  SETTINGS: 'settings',
  LOCAL_RECORDS: 'ds_local_records',
  RUN_STATE: 'run_state',
  AUTOREPLY_STATE: 'autoreply_state',
  LOGS: 'logs', // 运行日志（最近 2000 条，见 shared/logger.js）
  ALERT: 'last_alert', // 最近一次错误，侧边栏醒目提示
  FEISHU_TOKEN: 'feishu_token', // 飞书 tenant_access_token 和过期时间（不写日志）
  FEISHU_REV: 'feishu_rev', // 飞书表格写入后更新，通知页面刷新
  FEISHU_WIKI: 'feishu_wiki', // 知识库节点 token → 表格真实 token 的缓存
  BLACKLIST: 'blacklist', // 黑名单：号码 → { at, reason }，永不再联系
  FOLLOWUP_HISTORY: 'followup_history', // 每个号码收到过的话术（防止同一客户收到重复话术）
  COOP_STATE: 'coop_state', // 人工接管、最近动作（可撤销）、插件刚发出的消息、合作阶段停留时间（background/coop.js）
  SCRIPTS: 'script_library', // 话术库（shared/scripts.js），v0.10.0 起替代设置里的开场白、跟进话术和自动回复规则
  AI_KEY: 'ai_api_key', // AI 服务商的 API Key（只存在本机，和设置分开存，绝不写日志）
  AI_STATE: 'ai_state', // AI 调用次数、等我确认的 AI 建议、AI 判断记录（shared/ai.js）
  // 发送日志在 events:YYYY-MM-DD、events_days、contacted_phones 键，由 shared/events.js 独占维护
});

export const DEFAULT_SETTINGS = Object.freeze({
  dataSource: 'local', // local 本地数据表 / feishu-sheet 飞书电子表格
  defaultCountryCode: '1', // 默认国家区号：号码没写区号（不以 + / 00 开头且不超过 10 位）时自动加上；空字符串表示不加
  feishuAppId: '', // 飞书自建应用凭证（只存在本机 chrome.storage.local，不写日志）
  feishuAppSecret: '',
  feishuSheetUrl: '', // 电子表格链接：https://xxx.feishu.cn/sheets/<token>?sheet=<工作表ID>
  templates: '', // 开场白（打招呼语）模板，多条之间用单独一行 --- 分隔（由 openers 拼接而来，见 shared/template.js 的话术 ID）
  // openers: [{ id, text }]、followUpGroups: 第 2~5 轮各 [{ id, text }]、templateSeq: 下一个话术编号（只增不减）
  // 没有默认值：旧数据没有这几项时按顺序分配 ID，后台启动时写入
  greetingIndex: -1, // 侧边栏选定用第几条打招呼语（从 0 开始），-1 表示每次随机
  defaultName: '', // {客户名} 为空时使用的默认称呼
  sendMode: 'manual', // manual 人工确认 / batch 批次半自动 / auto 全自动
  sendDriver: 'dom', // 发送驱动：dom（默认，页面元素）/ wajs（试验，WPPConnect/WA-JS）
  intervalMinSec: 45, // 每条间隔（秒），实际会再加 ±20% 随机抖动
  intervalMaxSec: 90,
  batchSize: 8, // 每批数量
  batchRestMinMin: 10, // 批间休息（分钟，全自动模式）
  batchRestMaxMin: 20,
  dailyLimit: 40, // 每日上限
  sessionLimit: 20, // 单次会话上限（每次点「开始」算一次会话）
  autoReplyEnabled: false, // 自动回复总开关（侧边栏），默认关闭
  autoReplyOnlyKnown: true, // 只对数据表里有记录的号码自动回复
  autoReplyHourlyLimit: 20, // 全局每小时自动回复次数上限
  autoReplyPerContactDaily: 3, // 每个达人每天最多自动回复次数
  autoReplyDelayMinSec: 30, // 回复前随机等待（秒）
  autoReplyDelayMaxSec: 90,
  autoReplyImageGapMinSec: 3, // 文字发出后，每张图片之间的间隔（秒）
  autoReplyImageGapMaxSec: 8,
  autoReplyNotifyNoMatch: true, // 没匹配到自动回复话术时弹桌面通知
  takeoverHours: 24, // 我手动发过消息后，暂停对这个达人自动回复的小时数
  takeoverForever: false, // 改成永久暂停（直到在数据表里手动恢复）
  // AI 助手（v0.12.0，shared/ai.js、background/ai.js）。API Key 不在设置里，存在 ai_api_key 键
  aiEnabled: false, // 总开关；第一次开启要同意「达人消息会发给 AI 服务商」
  aiConsentAt: 0, // 同意的时间
  aiProvider: 'anthropic', // anthropic / openai（任意 OpenAI 兼容接口）
  aiEndpoint: '', // 接口地址，空 = 服务商默认地址
  aiModel: 'claude-opus-5-5', // 模型名称
  aiDailyLimit: 200, // 每天最多调用次数
  aiTimeoutSec: 30, // 意图识别超时（秒），超时按没匹配处理
  aiIntentEnabled: true, // 关键词没命中时用 AI 识别达人意图
  aiConfidence: 0.8, // 置信度达到这个值才自动发送
  aiDraftEnabled: false, // AI 草稿：没有合适的话术时起草一条回复，只显示在侧边栏，绝不自动发送
  autoAdvanceEnabled: true, // 按消息自动推进合作阶段（视频链接、TK 账号、收货）
  receivedKeywords: 'received, got it, got the, arrived, came today, delivered, 收到了, 到了, 收到货', // 「已收货」类关键词
  // 合作阶段停留提醒：{ 阶段: { value, unit: minute|hour|day, max } }，停留超过这么久（期间对方没发消息）就发「停留提醒」话术，最多 max 次
  coopNudges: { 已收货: { value: 5, unit: 'day', max: 2 } },
  coopInterestedStage: '有意向',
  coopShippedStage: '已寄样',
  coopReceivedStage: '已收货',
  coopVideoStage: '视频已发布',
  coopDoneStage: '已完成',
  replyRules: [], // 旧版自动回复规则（v0.10.0 起迁移到话术库，只用于迁移）
  greetingId: '', // 侧边栏选定的打招呼语（话术 ID），空 = 每次随机
  brands: [], // 品牌配置（shared/scripts.js 的 normalizeBrand）
  fallbackReplyEnabled: false, // 客户首次回复、没命中规则时的兜底话术
  fallbackReplyText: '',
  // 自动跟进（多轮建联）
  followUpRounds: 3, // 总轮数（含第 1 轮初次打招呼），1~5；1 表示不跟进
  followUpWaits: [
    // 第 n→n+1 轮之间的等待时间；unit：minute（测试用）/ hour / day
    { value: 48, unit: 'hour' },
    { value: 72, unit: 'hour' },
    { value: 72, unit: 'hour' },
    { value: 72, unit: 'hour' },
  ],
  followUpTemplates: ['', '', '', ''], // 第 2~5 轮的话术组，每组多条用单独一行 --- 分隔
  followUpPaused: false, // 侧边栏「暂停所有跟进」
  // 回复后跟进（v0.13.0）：达人回复过、我回了消息之后他又没动静，按这个节奏自动再发，0 = 关闭，最多 4 次
  replyFollowUpRounds: 0,
  replyFollowUpWaits: [
    { value: 48, unit: 'hour' },
    { value: 72, unit: 'hour' },
    { value: 72, unit: 'hour' },
    { value: 72, unit: 'hour' },
  ],
  replyFollowUpReuse: true, // 没有「回复后第 N 次跟进」话术时，用「第 N+1 轮跟进」的话术（和没回复的跟进一样）
  customPurposes: [], // 话术管理里自定义的用途名称（话术 purpose 为 custom:名称，只供手动使用）
  followUpPriority: 'followup', // 跟进和新建联谁优先：followup / new
  refusalKeywords: 'stop, unsubscribe, no thanks, not interested, 不需要, 别发了', // 拒绝类关键词
  exportIncludeLastMessage: false, // 导出 CSV 时是否包含「最后客户消息」
  eventRetentionDays: 180, // 发送日志保留天数
  // 意向和阶段的选项（设置页可自定义）：意向从高到低排列，「未判断」固定在最后，不用写
  intentOptions: ['高', '中', '低'],
  stageOptions: ['已回复', '已报价', '已寄样', '已成交', '已流失'],
  stopStages: ['已成交', '已流失'], // 改成这些阶段时停止自动跟进
  highIntent: '高', // 报表「新增高意向」统计的意向值（空 = 不统计）
  dealStage: '已成交', // 报表「新增成交」统计的阶段值（空 = 不统计）
  // 达人合作阶段（设置页可自定义，见 datasource/schema.js 的 coopOptions）
  coopStages: ['已建联', '有意向', '已确认', '待寄样', '已寄样', '已收货', '视频已发布', '已完成'],
  coopEndStages: ['不感兴趣', '不符合要求'],
  coopStopStages: ['已完成', '不感兴趣', '不符合要求'], // 改成这些时停止自动跟进
  coopRefusedStage: '不感兴趣', // 改成它等同已拒绝（状态「已拒绝」+ 黑名单），空 = 没有
  coopFirstStage: '已建联', // 第一次发出开场白后自动填的阶段，空 = 不自动填
  windowStart: '09:00', // 允许发送的时间段
  windowEnd: '20:00',
});

const LOCK_NAME = 'wa-outreach:storage-write';

const fallbackChains = new Map();
const LOCK_TIMEOUT_MS = 180_000;

/**
 * 用指定名字的锁串行执行 fn（跨页面 / service worker 共享）。不同名字的锁互不影响。
 * 等待锁超过 3 分钟抛错（不会在没拿到锁的情况下执行 fn），避免某一方卡住导致全部死锁。
 */
export function withLock(name, fn) {
  if (globalThis.navigator?.locks?.request) {
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(LOCK_TIMEOUT_MS) : undefined;
    return navigator.locks.request(name, signal ? { signal } : {}, () => fn()).catch((err) => {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error(`等待「${name}」超时（${LOCK_TIMEOUT_MS / 1000} 秒），可能有操作卡住了`);
      }
      throw err;
    });
  }
  // 没有 Web Locks 时退化为本上下文内的 Promise 链。
  const run = (fallbackChains.get(name) ?? Promise.resolve()).then(() => fn());
  fallbackChains.set(name, run.catch(() => {}));
  return run;
}

/** 存储写入锁。 */
export function withWriteLock(fn) {
  return withLock(LOCK_NAME, fn);
}

export async function get(key, fallback) {
  const res = await chrome.storage.local.get(key);
  return res[key] === undefined ? fallback : res[key];
}

export function set(key, value) {
  return withWriteLock(() => chrome.storage.local.set({ [key]: value }));
}

/**
 * 读-改-写，整个过程在锁内完成。
 * updater(current) 返回 { value, result }：value 写回存储，result 作为本函数的返回值。
 * updater 抛错时不写入。
 */
export function update(key, fallback, updater) {
  return withWriteLock(async () => {
    const current = await get(key, fallback);
    const { value, result } = await updater(current);
    await chrome.storage.local.set({ [key]: value });
    return result;
  });
}

/** 监听某个键的变化，返回取消监听的函数。 */
export function onKeyChanged(key, callback) {
  const listener = (changes, area) => {
    if (area === 'local' && Object.hasOwn(changes, key)) {
      callback(changes[key].newValue, changes[key].oldValue);
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

export async function getSettings() {
  const saved = await get(KEYS.SETTINGS, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

export function saveSettings(patch) {
  return update(KEYS.SETTINGS, {}, (current) => {
    const value = { ...current, ...patch };
    return { value, result: { ...DEFAULT_SETTINGS, ...value } };
  });
}
