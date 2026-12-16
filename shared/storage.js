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
  FEISHU_COLUMNS: 'feishu_columns', // 最近一次检查飞书表头的结果（v0.18.2）：{ at, sheet, added, missing, error, aliases, disabled }
  FEISHU_ALIAS_KEEP: 'feishu_alias_keep', // 名字相近的列我选了「保持原样」：['标准列名|表头原文']（v0.18.2）
  BLACKLIST: 'blacklist', // 黑名单：号码 → { at, reason }，永不再联系
  FOLLOWUP_HISTORY: 'followup_history', // 每个号码收到过的话术（防止同一客户收到重复话术）
  COOP_STATE: 'coop_state', // 人工接管、最近动作（可撤销）、插件刚发出的消息（background/coop.js）
  SCRIPTS: 'script_library', // 话术库（shared/scripts.js），v0.10.0 起替代设置里的开场白、跟进话术和自动回复规则
  AI_KEY: 'ai_api_key', // AI 服务商的 API Key（只存在本机，和设置分开存，绝不写日志）
  AI_STATE: 'ai_state', // AI 调用次数和 token 用量（shared/ai.js）
  LID_MAP: 'lid_map', // @lid 对话 ID → { phone, at }：wa-js 查号码时拿到的 lid，或我手动关联的（background/autoreply.js）
  AI_RULES: 'ai_rules', // AI 判断规则和回复规则（当前版本 + 最近 10 个版本，shared/ai-rules.js）
  AI_LOG: 'ai_log', // AI 日志：测试和影子模式的每次判断（最近 1000 条，含消息摘要和回复文字，只存在本机，background/ai-reply.js）
  AI_TESTS: 'ai_tests', // 设置页 AI 测试用例（名称、阶段、对话、期望）
  UI_COLLAPSED: 'ui_collapsed', // 侧边栏各分组的展开 / 收起（分组名 → true 展开 / false 收起）
  UI_FOCUS: 'ui_focus', // 点桌面通知时让侧边栏切到「对话」：{ tab, at }
  AI_DRAFTS: 'ai_drafts', // v0.17.0 草稿确认：号码 → 一份草稿或「需要你处理」（shared/ai-drafts.js，background/ai-reply.js）
  AI_INIT: 'ai_init', // v0.18.0 AI 补判的结果，等我确认：号码 → { id, at, stage, reviews, wantedProduct, action, reply, images, reason, ok, errors }（background/ai-reply.js）
  AI_INIT_IGNORED: 'ai_init_ignored', // 我点了「忽略」的补判：号码 → 时间（收到消息时不再自动补判；批量补判照样包括）
  HISTORY_SCAN: 'history_scan', // v0.18.0 扫描聊天历史的时间：号码 → 时间（同一号码 24 小时一次，background/history-scan.js）
  BATCH_JOB: 'batch_job', // v0.18.0 批量扫描 / 批量补判的进度：{ id, kind, phones, done, found, errors, stop, startedAt, finishedAt }
  AI_PENDING: 'ai_pending', // 等对方停 2 分钟再调用 AI：号码 → { due, chatId }（background/ai-reply.js）
  FAKE_REPLY_BACKUP: 'fake_reply_backup', // v0.18.1 一次性修复前的旧值和删掉的「收到回复」事件（background/repair.js）
  STAGE_BACKUP_V018: 'coop_stage_backup_v018', // v0.18.0 迁移前的旧合作阶段和审核列（datasource/index.js 的 migrateV018Stages，设置页可导出）
  REVIEW_LOCAL: 'review_local', // 飞书表格缺少「主页审核」「视频审核」「报名审核」列时，审核状态存在这里：号码 → { 列名: 值 }（v0.18.0）
  STAGE_BACKUP: 'coop_stage_backup_v015', // v0.15.0 迁移前的旧合作阶段（datasource/index.js 的 migrateOldStages，设置页可导出）
  // 发送日志在 events:YYYY-MM-DD、events_days、contacted_phones 键，由 shared/events.js 独占维护
});

export const DEFAULT_SETTINGS = Object.freeze({
  dataSource: 'local', // local 本地数据表 / feishu-sheet 飞书电子表格
  defaultCountryCode: '1', // 默认国家区号：号码没写区号（不以 + / 00 开头且不超过 10 位）时自动加上；空字符串表示不加
  feishuAppId: '', // 飞书自建应用凭证（只存在本机 chrome.storage.local，不写日志）
  feishuAppSecret: '',
  feishuSheetUrl: '', // 电子表格链接：https://xxx.feishu.cn/sheets/<token>?sheet=<工作表ID>
  feishuAutoColumns: true, // 自动补齐飞书表格缺少的列（v0.18.2）：只在表头最后追加，不动已有列和数据
  templates: '', // 开场白（打招呼语）模板，多条之间用单独一行 --- 分隔（由 openers 拼接而来，见 shared/template.js 的话术 ID）
  // openers: [{ id, text }]、followUpGroups: 第 2~5 轮各 [{ id, text }]、templateSeq: 下一个话术编号（只增不减）
  // 没有默认值：旧数据没有这几项时按顺序分配 ID，后台启动时写入
  greetingIndex: -1, // 侧边栏选定用第几条打招呼语（从 0 开始），-1 表示每次随机
  defaultName: '', // {客户名} 为空时使用的默认称呼
  sendMode: 'manual', // manual 人工确认 / batch 批次半自动 / auto 全自动
  sendDriver: 'wajs', // 发送驱动：wajs（默认，推荐，WPPConnect/WA-JS）/ dom（备用，页面元素）。v0.14.0 起默认 wa-js，已经存过设置的不改
  intervalMinSec: 45, // 每条间隔（秒），实际会再加 ±20% 随机抖动
  intervalMaxSec: 90,
  batchSize: 8, // 每批数量
  batchRestMinMin: 10, // 批间休息（分钟，全自动模式）
  batchRestMaxMin: 20,
  dailyLimit: 40, // 每日上限
  sessionLimit: 20, // 单次会话上限（每次点「开始」算一次会话）
  // 自动回复的发送队列（background/autoreply.js）v0.14.0 起暂时没有调用方，v0.15 的 AI 回复会复用下面这些上限和等待
  autoReplyEnabled: false, // 自动回复总开关（v0.14.0 起界面上没有开关，留给 v0.15）
  autoReplyOnlyKnown: true, // 只对数据表里有记录的号码自动回复
  autoReplyHourlyLimit: 20, // 全局每小时自动回复次数上限
  autoReplyPerContactDaily: 3, // 每个达人每天最多自动回复次数
  autoReplyDelayMinSec: 30, // 回复前随机等待（秒）
  autoReplyDelayMaxSec: 90,
  autoReplyImageGapMinSec: 3, // 文字发出后，每张图片之间的间隔（秒）
  autoReplyImageGapMaxSec: 8,
  takeoverHours: 24, // 我手动发过消息后，暂停对这个达人自动回复的小时数
  takeoverForever: false, // 改成永久暂停（直到在数据表里手动恢复）
  // AI 助手（v0.12.0，shared/ai.js、background/ai.js）。API Key 不在设置里，存在 ai_api_key 键
  aiEnabled: false, // 总开关；第一次开启要同意「达人消息会发给 AI 服务商」
  aiConsentAt: 0, // 同意的时间
  aiDataConsentAt: 0, // v0.16.0：同意「达人的消息会发给 AI 服务商」的时间（之前的同意只针对测试连接，不算）
  aiPreset: '', // 服务商预设（v0.16.0）：minimax（MiniMax 国际版）/ custom（自定义 OpenAI 兼容接口）；空 = 按接口地址判断
  aiEndpoint: '', // 自定义接口地址（完整的 Chat Completions 地址，例如 https://api.example.com/v1/chat/completions）；MiniMax 预设不用
  aiModel: '', // 模型名称；MiniMax 预设留空时用 MINIMAX_DEFAULT_MODEL
  aiReasoningEffort: 'low', // 思考深度（只对 MiniMax 模型传）：low / medium / high / xhigh / max / off（只有 MiniMax-M3 能关）/ ''（不传）
  aiMode: 'off', // AI 工作模式（v0.17.0）：off 关闭 / shadow 影子模式（只写 AI 日志）/ draft 草稿确认（写好回复放进侧边栏，我确认后才发送）。v0.16 的 aiShadowMode 升级时换成 shadow
  // AI 回复的内容校验（v0.16.0）：内容由我在「回复规则」里约束，下面这些默认关闭
  aiCheckBanned: false, // 禁用词
  aiBannedWords: '', // 禁用词，一行一个（忽略大小写）
  aiCheckMoney: false, // 金额（$、USD、元、美元 加数字）
  aiCheckLength: false, // 回复长度上限
  aiMaxReplyChars: 600,
  aiBlockUrls: true, // 拦截 AI 自己写的网址（只允许 {报名链接}、{品牌链接} 替换出来的），默认开
  aiDailyLimit: 200, // 每天最多调用次数
  aiChatLimit: 40, // 发给 AI 的最近聊天条数（v0.18.0，20~100）
  aiDraftDuringTakeover: true, // 人工跟进中也生成草稿 / 影子判断（v0.18.0，草稿标「你正在跟进」；我手动回复照样作废草稿）
  aiTimeoutSec: 30, // 每次请求的超时（秒）
  // 达人合作流程（v0.15.0）
  autoCreateInbound: true, // 不在数据表里的号码主动发来消息：自动建档（来源「主动联系」，合作阶段「收集资料」）
  receiptAskDays: [3, 6, 10], // 下单后第几天提醒我问收货（最多 3 次；空 = 不提醒）
  replyRules: [], // 旧版自动回复规则（v0.10.0 起迁移到话术库，只用于迁移）
  greetingId: '', // 侧边栏选定的打招呼语（话术 ID），空 = 每次随机
  brands: [], // 品牌配置（shared/scripts.js 的 normalizeBrand）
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
  followUpPriority: 'followup', // 跟进和新建联谁优先：followup / new
  refusalKeywords: 'stop, unsubscribe, 别发了', // 拒绝词：只放明确拒绝的说法。命中 → 状态「已拒绝」、合作阶段「不感兴趣」，不再跟进（不拉黑）
  exportIncludeLastMessage: false, // 导出 CSV 时是否包含「最后客户消息」
  eventRetentionDays: 180, // 发送日志保留天数
  windowStart: '09:00', // 允许发送的时间段
  windowEnd: '20:00',
});

/**
 * v0.14.0 删掉的设置：升级时从 storage 里清掉（background/migrate.js），避免残留。
 * 合作阶段、阶段的选项改成固定的（datasource/schema.js；意向选项 v0.15.0 恢复自定义，v0.18.2 删掉），关键词自动回复、兜底话术、AI 意图识别、
 * 回复后跟进、停留提醒、自定义用途都删除了。
 */
export const REMOVED_SETTINGS = Object.freeze([
  'aiShadowMode', // v0.17.0 换成 aiMode（migrateSettings 先转换再删）
  'fallbackReplyEnabled',
  'fallbackReplyText',
  'replyFollowUpRounds',
  'replyFollowUpWaits',
  'replyFollowUpReuse',
  'coopNudges',
  'customPurposes',
  'stageOptions',
  'stopStages',
  'highIntent',
  'dealStage',
  'coopStages',
  'coopEndStages',
  'coopStopStages',
  'coopRefusedStage',
  'coopFirstStage',
  'coopInterestedStage',
  'coopShippedStage',
  'coopReceivedStage',
  'coopVideoStage',
  'coopDoneStage',
  'autoReplyNotifyNoMatch',
  'aiProvider',
  'aiIntentEnabled',
  'aiConfidence',
  'aiDraftEnabled',
  // v0.15.0：按消息自动推进改成固定流程里的识别规则
  'autoAdvanceEnabled',
  'receivedKeywords',
  // v0.18.2：删掉「意向」（不再读写意向列）
  'intentOptions',
]);

/** v0.14 及以前的默认拒绝词。升级时只有没改过的才换成新的默认值（background/migrate.js）。 */
export const OLD_DEFAULT_REFUSAL = 'stop, unsubscribe, no thanks, not interested, 不需要, 别发了';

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
