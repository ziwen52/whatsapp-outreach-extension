// 「导出到桌面端」（v0.13.1）：把插件的数据打包成一个 .zip，迁移到桌面应用 Creator Desk。
//
// zip 里的文件（字段说明在 FORMAT.md，也一起放进 zip）：
//   manifest.json   插件版本、导出时间、每个文件的记录数
//   creators.json   数据表全部记录（不含「收件地址」列；完整地址本来就只加密存在本机，也不导出）
//   templates.json  话术库全部话术（保留原编号）+ images/ 话术图片
//   brands.json     品牌配置 + brand-images/ 品牌示意图
//   blacklist.json  黑名单和拒绝词
//   settings.json   节奏、跟进规则等设置（不含 API Key、飞书凭证，也不含只用于旧版迁移的字段）
//   events.json     发送日志全部事件
//   FORMAT.md       以上各文件的字段名和含义
//
// buildExport 是纯函数（图片 Blob 原样传过去），可以在 Node 里自测；collectExportData 读取 chrome.storage 和 IndexedDB。
// 只在页面上生成文件让用户下载，不联网、不写日志正文（日志只记各类数量）。
import { COLUMNS } from '../datasource/schema.js';
import { listAll } from '../datasource/index.js';
import { KEYS, get, getSettings } from './storage.js';
import { getLibrary, normalizeBrand, purposeName } from './scripts.js';
import { getImage, extOf } from './images.js';
import { getBlacklist } from './blacklist.js';
import { listEvents } from './events.js';
import { splitKeywords } from './followup.js';

export const EXPORT_FORMAT = 'creator-desk-export';
export const EXPORT_FORMAT_VERSION = 5; // v0.17.0：设置里 aiShadowMode 换成 aiMode（off / shadow / draft）。v4 = v0.16.0：品牌新增 signupLink（报名链接），设置里新增 AI 相关项（aiPreset、aiReasoningEffort、aiShadowMode、内容校验开关）。v3 = v0.15.0：合作阶段换成固定流程，加回意向列，新增来源、亚马逊主页、合作政策、审核备注、下单时间、收货时间列和 stageAt / receipt，新事件（审核、建档、标记骗子）

/** 不导出的数据表列（只有「城市, 国家」，但按要求整列不导出）。 */
export const EXCLUDED_COLUMNS = Object.freeze(['收件地址']);
export const CREATOR_COLUMNS = Object.freeze(COLUMNS.filter((c) => !EXCLUDED_COLUMNS.includes(c)));

// 不导出的设置：凭证、放在别的文件里的、只用于旧版迁移的
const SECRET_SETTINGS = ['feishuAppId', 'feishuAppSecret', 'feishuSheetUrl'];
const ELSEWHERE_SETTINGS = ['brands', 'refusalKeywords'];
const LEGACY_SETTINGS = ['templates', 'followUpTemplates', 'replyRules', 'openers', 'followUpGroups', 'templateSeq', 'greetingIndex'];
// 名字像凭证的一律不导出（API Key 本来就不在设置里，这里再兜底一次）
const SECRET_NAME = /(secret|token|password|apikey|api_key|credential)/i;

/** 设置里可以导出的部分：{ settings, excluded }。 */
export function sanitizeSettings(settings) {
  const out = {};
  const excluded = [];
  for (const [k, v] of Object.entries(settings || {})) {
    if (SECRET_SETTINGS.includes(k) || LEGACY_SETTINGS.includes(k) || SECRET_NAME.test(k)) {
      excluded.push(k);
      continue;
    }
    if (ELSEWHERE_SETTINGS.includes(k)) continue;
    out[k] = v;
  }
  return { settings: out, excluded: excluded.sort() };
}

/** 一条数据表记录 → 导出的对象：id + 全部列（没有的列是空字符串），不含收件地址。 */
export function creatorRow(record) {
  const row = { id: String(record?.id ?? '') };
  for (const c of CREATOR_COLUMNS) row[c] = record?.[c] == null ? '' : String(record[c]);
  return row;
}

const imagePath = (dir, id, type) => `${dir}/${String(id).replace(/[^\w.-]/g, '_')}.${extOf(type)}`;

/**
 * 生成 zip 里的文件。
 * data：{ records, library, settings, blacklist, events, firstContact, takeover, stageAt, receipt, images: Map(id → { blob, type }), pluginVersion, now }
 * 返回 { files: [{ name, data, store? }], counts }。
 */
export function buildExport(data) {
  const now = Number(data.now) || Date.now();
  const images = data.images instanceof Map ? data.images : new Map();
  const files = [];
  const missing = new Set();
  const addImages = (ids, dir) => {
    const map = {};
    for (const id of [...new Set(ids)]) {
      const img = images.get(id);
      if (!img?.blob) {
        missing.add(id);
        continue;
      }
      map[id] = imagePath(dir, id, img.type || img.blob.type);
      files.push({ name: map[id], data: img.blob, store: true });
    }
    return map;
  };

  // 数据表
  const records = (data.records || []).map(creatorRow);
  const takeover = {};
  for (const [phone, t] of Object.entries(data.takeover || {})) takeover[phone] = { since: Number(t?.since) || 0, until: Number(t?.until) || 0 };
  const stageAt = {};
  for (const [phone, x] of Object.entries(data.stageAt || {})) if (x?.stage) stageAt[phone] = { stage: String(x.stage), at: Number(x.at) || 0 };
  const receipt = {};
  for (const [phone, x] of Object.entries(data.receipt || {})) {
    if (!x) continue;
    receipt[phone] = { orderedAt: Number(x.orderedAt) || 0, days: (x.days || []).map(Number), sent: Number(x.sent) || 0, next: Number(x.next) || 0, dueAt: Number(x.dueAt) || 0 };
  }
  const creators = { columns: CREATOR_COLUMNS, excludedColumns: EXCLUDED_COLUMNS, records, takeover, stageAt, receipt };

  // 话术库
  const items = (data.library?.items || []).map((s) => ({ ...s, purposeName: purposeName(s) }));
  const templateImages = addImages(items.flatMap((s) => s.images || []), 'images');
  const templates = { seq: Number(data.library?.seq) || 1, items, imageFiles: templateImages };

  // 品牌
  const brandList = (data.settings?.brands || []).map(normalizeBrand);
  const brandImages = addImages(brandList.flatMap((b) => b.images), 'brand-images');
  const brands = { brands: brandList, imageFiles: brandImages };

  // 黑名单、拒绝词
  const phones = Object.entries(data.blacklist || {})
    .map(([phone, v]) => ({ phone, at: Number(v?.at) || 0, reason: String(v?.reason ?? '') }))
    .sort((a, b) => a.at - b.at);
  const refusal = String(data.settings?.refusalKeywords ?? '');
  const blacklist = { phones, refusalKeywords: refusal, refusalKeywordList: splitKeywords(refusal) };

  // 设置
  const s = sanitizeSettings(data.settings);
  const settings = { settings: s.settings, excludedKeys: s.excluded };

  // 发送日志
  const eventList = [...(data.events || [])].sort((a, b) => (a.at || 0) - (b.at || 0));
  const events = { events: eventList, firstContactAt: { ...(data.firstContact || {}) } };

  const counts = {
    creators: records.length,
    templates: items.length,
    templateImages: Object.keys(templateImages).length,
    brands: brandList.length,
    brandImages: Object.keys(brandImages).length,
    blacklist: phones.length,
    refusalKeywords: blacklist.refusalKeywordList.length,
    settings: Object.keys(s.settings).length,
    events: eventList.length,
    missingImages: missing.size,
  };
  const json = (v) => JSON.stringify(v, null, 2);
  const manifest = {
    format: EXPORT_FORMAT,
    formatVersion: EXPORT_FORMAT_VERSION,
    source: 'WhatsApp 建联助手',
    pluginVersion: String(data.pluginVersion || ''),
    exportedAt: new Date(now).toISOString(),
    exportedAtMs: now,
    dataSource: String(data.settings?.dataSource || ''),
    files: {
      'creators.json': { records: counts.creators },
      'templates.json': { records: counts.templates },
      'images/': { files: counts.templateImages },
      'brands.json': { records: counts.brands },
      'brand-images/': { files: counts.brandImages },
      'blacklist.json': { records: counts.blacklist, refusalKeywords: counts.refusalKeywords },
      'settings.json': { records: counts.settings },
      'events.json': { records: counts.events },
    },
    missingImages: [...missing],
  };
  files.unshift(
    { name: 'manifest.json', data: json(manifest) },
    { name: 'FORMAT.md', data: FORMAT_MD },
    { name: 'creators.json', data: json(creators) },
    { name: 'templates.json', data: json(templates) },
    { name: 'brands.json', data: json(brands) },
    { name: 'blacklist.json', data: json(blacklist) },
    { name: 'settings.json', data: json(settings) },
    { name: 'events.json', data: json(events) },
  );
  return { files, counts };
}

/** 读取全部要导出的数据（页面里调用）。 */
export async function collectExportData() {
  const settings = await getSettings();
  const [records, library, blacklist, events, contacted, coop] = await Promise.all([
    listAll(),
    getLibrary(settings),
    getBlacklist(),
    listEvents('0000-01-01', '9999-12-31'),
    chrome.storage.local.get('contacted_phones'),
    get(KEYS.COOP_STATE, null),
  ]);
  const ids = new Set([...library.items.flatMap((s) => s.images || []), ...(settings.brands || []).flatMap((b) => b?.images || [])]);
  const images = new Map();
  for (const id of ids) {
    const img = await getImage(id);
    if (img?.blob) images.set(id, { blob: img.blob, type: img.type });
  }
  return {
    records,
    library,
    settings,
    blacklist,
    events,
    firstContact: contacted?.contacted_phones || {},
    takeover: coop?.takeover || {},
    stageAt: coop?.stageAt || {},
    receipt: coop?.receipt || {},
    images,
    pluginVersion: globalThis.chrome?.runtime?.getManifest?.().version || '',
    now: Date.now(),
  };
}

export const FORMAT_MD = `# WhatsApp 建联助手 → Creator Desk 导出格式

格式名 \`${EXPORT_FORMAT}\`，格式版本 ${EXPORT_FORMAT_VERSION}。所有 JSON 文件都是 UTF-8。时间字段名以 \`At\` 结尾或叫 \`at\`、\`since\`、\`until\` 的，是**毫秒时间戳**（Unix 毫秒，0 = 没有）；数据表里的时间列是**本地时间文字**（\`YYYY-MM-DD HH:mm:ss\`，导出时原样保留）。

## manifest.json

| 字段 | 含义 |
|---|---|
| format | 固定为 \`${EXPORT_FORMAT}\` |
| formatVersion | 格式版本（整数），以后格式改了会加 1 |
| source | 固定为「WhatsApp 建联助手」 |
| pluginVersion | 导出时插件的版本号 |
| exportedAt / exportedAtMs | 导出时间（ISO 8601 / 毫秒） |
| dataSource | 记录来自哪里：\`local\` 本地数据表 / \`feishu-sheet\` 飞书电子表格 |
| files | 每个文件的记录数：\`{ "creators.json": { "records": 120 }, "images/": { "files": 8 }, ... }\` |
| missingImages | 话术或品牌引用了、但本机找不到的图片编号（这些图片没有导出） |

## creators.json（数据表）

\`\`\`json
{ "columns": [...], "excludedColumns": ["收件地址"], "records": [ { "id": "...", "手机号": "...", ... } ],
  "takeover": { "号码": { "since": 0, "until": 0 } }, "stageAt": { "号码": { "stage": "资料待审核", "at": 0 } },
  "receipt": { "号码": { "orderedAt": 0, "days": [3, 6, 10], "sent": 0, "next": 0, "dueAt": 0 } } }
\`\`\`

- \`records\`：数据表全部记录。每条都有 \`id\`（插件内部编号）和 \`columns\` 里的全部列，值都是字符串，没填是空字符串。**不包括「收件地址」**（完整地址加密存在插件本机，不导出，需要的话请在桌面端重新填写）。
- \`takeover\`：人工接管（我手动发过消息、转为人工跟进）的号码：\`since\` 开始时间，\`until\` 结束时间（0 = 永久，直到手动恢复）。和数据表「人工跟进」列一致。合作阶段「人工讲解」本身就是永久人工，不在这里。
- \`stageAt\`：最近一次通过插件改合作阶段的阶段和时间（\`stage\` 和记录当前的合作阶段一样时，\`at\` 就是进入这个阶段的时间，算「等了多久」用）。
- \`receipt\`：下单后问收货的提醒：\`orderedAt\` 下单时间，\`days\` 第几天提醒，\`sent\` 已经提醒了几次，\`next\` 下次提醒时间（0 = 没有了），\`dueAt\` 最近一次提醒的时间（0 = 已经处理）。

| 列 | 含义 |
|---|---|
| 手机号 | 纯数字，含国家区号，不带 +（例如 14155552671）。一个号码一位达人 |
| 客户名 | 达人称呼，话术里的 {客户名} |
| 公司、国家 | 自由填写 |
| 话术模板 | 这条记录专用的开场白（有内容时优先用它） |
| 意向 | 高 / 中 / 低（选项可以自定义，见 settings.json 的 intentOptions）；空 = 未判断 |
| 状态 | 发送状态：未建联 / 发送中 / 已建联·等待回复 / 主动联系·等待Amazon主页（已回复）/ 号码未注册 / 发送失败 / 跳过 / 待跟进 / 已结束-无回复 / 已拒绝；也可能是用户自己写的其他状态，原样保留 |
| 阶段 | 销售阶段：已回复 / 已报价 / 已寄样 / 已成交 / 已流失（固定选项；旧数据可能有别的值，原样保留） |
| 发送时间 | 第 1 轮（开场白）发出的时间 |
| 已发内容 | 最近一次插件发出的文字 |
| 失败原因 | 最近一次失败或跳过的原因 |
| 最后回复时间 | 达人最后一条消息的时间 |
| 跟进轮次 | 已经发到第几轮（1 = 只发了开场白） |
| 上次发送时间 | 最近一轮发出的时间 |
| 下次跟进时间 | 到这个时间还没回复就发下一轮；空 = 不再跟进 |
| 最后客户消息 | 达人最近一条消息（最多 200 字；图片等显示为 [图片]） |
| 合作品牌 | 品牌名称，对应 brands.json 的 \`name\`（不区分大小写） |
| TK 账号 | TikTok 账号（@用户名或主页链接） |
| 粉丝数 | 手填 |
| 合作阶段 | 达人合作流程（v0.15.0 起固定）：已建联 → 收集资料 → 资料待审核 → 待验证视频 → 视频待审核 → 待填报名 → 报名待确认 → 人工讲解 → 已下单 → 已收货；结束状态：不感兴趣（不再跟进，不拉黑）、不符合要求、骗子（进黑名单）。资料待审核、视频待审核、报名待确认是等我审核的关卡；人工讲解只有我来聊。v0.14 以前的旧值已换成新名字：有意向 → 收集资料，已确认 / 待寄样 → 人工讲解，已寄样 → 已下单，视频已发布 / 已完成 → 已收货 |
| 来源 | 开场白（插件发出开场白建联的）/ 主动联系（达人先发来消息、自动建档的）；空 = v0.15.0 以前的记录 |
| 亚马逊主页 | 达人的亚马逊店铺或个人主页链接（amazon.*/shop/…、amazon.*/gp/profile/…、amzn.to/…） |
| 合作政策 | 资料审核通过时我填的合作政策 |
| 审核备注 | 审核不通过、退回、请对方重录的原因 |
| 下单时间、收货时间 | 合作阶段改成「已下单」「已收货」时自动填（本地时间文字） |
| 款式/颜色 | 寄样的款式 |
| 物流单号 | 寄样物流单号 |
| 视频链接 | 达人发布的 TikTok 视频链接（v0.15.0 起流程里不用，保留旧数据） |
| 视频审核结果 | 空 / 通过 / 需修改（同上） |
| 人工跟进 | 「人工跟进中（至 MM-DD HH:mm）」或「人工跟进中（永久）」；空 = 没有接管 |
| 备注 | 自由填写 |

## templates.json + images/（话术库）

\`\`\`json
{ "seq": 42, "items": [ {...} ], "imageFiles": { "图片编号": "images/图片编号.jpg" } }
\`\`\`

- \`seq\`：下一个话术编号的数字（T42）。编号只增不减，删除后不再使用；**桌面端请保留原编号**，发送日志里的 \`templateId\` 就是它。
- \`imageFiles\`：图片编号 → zip 里的文件路径。

每条话术（\`items\` 里的对象）：

| 字段 | 含义 |
|---|---|
| id | 话术编号，例如 T12 |
| name | 名称 |
| purpose | 用途：\`opener\` 开场白 / \`followup\` 跟进（没回复时）/ \`reference\` 参考素材（插件不发送） |
| round | 跟进：第几轮（2~5）；其他用途没有这个字段 |
| purposeName | 用途的中文显示名（例如「第 2 轮跟进」），只是方便看 |
| text | 话术正文，可以有变量：{客户名} {品牌名} {品牌账号} {品牌标签} {视频要求} {合作标注} {物流单号} 等，发送时按达人和品牌替换 |
| stages | 适用的合作阶段（数组，空 = 全部阶段） |
| brands | 适用的品牌名称（数组，空 = 全部品牌） |
| lang | 语言（自由填写） |
| note | 备注（例如中文翻译） |
| images | 图片编号数组（按发送顺序），文件见 \`imageFiles\` |
| enabled | 是否启用 |
| 其他字段 | 插件内部用的（例如创建 / 修改时间），可以忽略 |

## brands.json + brand-images/（品牌）

\`\`\`json
{ "brands": [ {...} ], "imageFiles": { "图片编号": "brand-images/图片编号.jpg" } }
\`\`\`

| 字段 | 含义 |
|---|---|
| id | 品牌编号 |
| name | 品牌名称（数据表「合作品牌」按它匹配） |
| account | 品牌官方账号，话术里的 {品牌账号} |
| tags | 默认标签，{品牌标签} |
| videoReq | 视频要求，{视频要求} |
| images | 示意图编号数组，文件见 \`imageFiles\` |
| link | 店铺链接，{品牌链接} |
| signupLink | 报名链接，{报名链接}（v0.16.0，格式版本 4 起） |
| disclosure | 合作标注文字（例如 #ad #gifted），{合作标注} |

## blacklist.json（黑名单和拒绝词）

| 字段 | 含义 |
|---|---|
| phones | 黑名单号码：\`[{ "phone": "14155552671", "at": 毫秒, "reason": "合作阶段：骗子" }]\`。这些号码永不再联系（不发送、不跟进，导入时跳过）。v0.15.0 起只有标「骗子」的自动加入；以前回复拒绝词、改「不感兴趣」加进来的也还在 |
| refusalKeywords | 拒绝词原文（逗号或换行分隔） |
| refusalKeywordList | 拆好的拒绝词（小写）。英文按整词匹配（stop 不匹配 stopped），中文按包含匹配；达人消息命中就改「已拒绝」、合作阶段「不感兴趣」，不再跟进（v0.15.0 起不拉黑） |

## settings.json（设置）

\`\`\`json
{ "settings": { ... }, "excludedKeys": ["feishuAppSecret", ...] }
\`\`\`

\`excludedKeys\` 是没有导出的设置名（凭证、只用于旧版迁移的字段）。API Key、飞书 App ID / App Secret / 表格链接都**不导出**。主要的设置：

| 字段 | 含义 |
|---|---|
| sendMode | 发送模式：manual 人工确认 / batch 批次半自动 / auto 全自动 |
| sendDriver | 发送驱动：wajs（推荐）/ dom |
| intervalMinSec、intervalMaxSec | 每条之间的随机间隔（秒，另加 ±20% 抖动） |
| batchSize、batchRestMinMin、batchRestMaxMin | 每批数量、批间休息（分钟） |
| dailyLimit、sessionLimit | 每日上限、单次会话上限 |
| windowStart、windowEnd | 允许发送的时间段（HH:mm） |
| defaultCountryCode | 默认国家区号 |
| defaultName | {客户名} 为空时的默认称呼 |
| greetingId | 选定的开场白编号（空 = 随机） |
| followUpRounds | 总轮数 1~5（含第 1 轮开场白） |
| followUpWaits | 第 n 轮到第 n+1 轮的等待：\`[{ "value": 48, "unit": "hour" }]\`，unit 为 minute / hour / day |
| followUpPriority | followup 跟进优先 / new 新建联优先 |
| followUpPaused | 是否暂停所有跟进 |
| autoCreateInbound | 主动联系的新号码是否自动建档 |
| receiptAskDays | 下单后第几天提醒问收货（最多 3 个） |
| intentOptions | 「意向」列的选项，从高到低（「未判断」不在里面，固定最后） |
| autoReplyOnlyKnown | 收到消息时只处理数据表里的号码 |
| autoReply*（其他） | 自动回复的节奏和上限，v0.14.0 起插件不自动回复，留给以后的版本 |
| takeoverHours、takeoverForever | 手动发消息后「人工跟进中」持续的小时数、是否永久 |
| eventRetentionDays | 发送日志保留天数 |
| ai* | AI 助手设置（OpenAI 兼容接口地址、模型、上限、开关），不含 API Key |
| 其他字段 | 插件内部用的，可以忽略 |

## events.json（发送日志）

\`\`\`json
{ "events": [ { "at": 毫秒, "type": "新建联发送", "phone": "14155552671", ... } ], "firstContactAt": { "号码": 毫秒 } }
\`\`\`

- \`firstContactAt\`：插件第一次给这个号码发消息的时间（报表的回复率只算插件联系过的达人）。
- 事件按时间从早到晚排列，**不含消息正文**。没有值的字段不写。

| type | 含义和字段 |
|---|---|
| 新建联发送 | 发出开场白：\`round\`=1，\`templateId\` 话术编号，\`driver\` |
| 跟进发送 | 发出第 \`round\` 轮跟进（2~5）：\`templateId\`，\`driver\` |
| 收到回复 | 达人发来消息（同一号码同一天只记一次）：\`contacted\` 是否被插件联系过 |
| 状态变化 | \`from\` → \`to\`（状态列） |
| 阶段变化 | \`field\` 是「意向」「阶段」或「合作阶段」，\`from\` → \`to\`。合作阶段的还带 \`by\`（me 我 / ai / rule 插件规则）、\`reason\` 原因，离开审核关卡的带 \`waitMs\`（在关卡里等了多少毫秒） |
| 审核 | 「待我审核」里的操作：\`gate\` 关卡，\`result\` 结果（例如「资料审核通过」「请对方重录」），\`reason\` 原因 |
| 建档 | 主动联系的新号码自动建档：\`to\` 初始合作阶段 |
| 标记骗子 | 合作阶段改成「骗子」、号码进了黑名单：\`by\` |

v0.14 以前的「阶段变化」里合作阶段是旧名字（有意向、已寄样 …），不会改写。旧版本（v0.13.x 及以前）留下的事件还可能有：回复后跟进发送、阶段提醒发送、自动回复（\`templateId\`、\`stage\`、\`driver\`、\`ai\`）、意向变化（\`from\` → \`to\`，意向列）。原样导出。

其他可能出现的字段：\`stage\`、\`field\`（变化的列名）等，含义见字段名。
`;

/** 自测（Node 里运行：node -e "import('./shared/desktop-export.js').then(m => m.runSelfTests())"）。 */
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const blob = (t) => ({ type: t, size: 3 });
  const out = buildExport({
    records: [{ id: 'r1', 手机号: '15550001111', 客户名: 'Test', 收件地址: 'Austin, US', 合作阶段: '已寄样', 粉丝数: 1200 }],
    library: { seq: 5, items: [{ id: 'T1', name: 'a', purpose: 'opener', text: 'Hi', images: ['img1', 'gone'], enabled: true }, { id: 'T4', name: 'b', purpose: 'reference', text: 'x', images: ['img1'] }] },
    settings: { feishuAppId: 'cli_x', feishuAppSecret: 's', feishuSheetUrl: 'u', someToken: 't', templates: 'old', dailyLimit: 40, followUpWaits: [{ value: 2, unit: 'day' }], refusalKeywords: 'stop, 不需要', receivedKeywords: 'received', brands: [{ id: 'b1', name: 'FOX', images: ['bimg'] }] },
    blacklist: { 15550002222: { at: 5, reason: 'stop' } },
    events: [{ at: 2, type: '跟进发送', phone: '1' }, { at: 1, type: '新建联发送', phone: '1' }],
    firstContact: { 1: 1 },
    takeover: { 15550001111: { since: 3, until: 0, column: true } },
    stageAt: { 15550001111: { stage: '已下单', at: 7 } },
    receipt: { 15550001111: { orderedAt: 7, days: [3, 6, 10], sent: 1, next: 9, dueAt: 8, junk: 'x' } },
    images: new Map([['img1', { blob: blob('image/png'), type: 'image/png' }], ['bimg', { blob: blob('image/jpeg'), type: 'image/jpeg' }]]),
    pluginVersion: '0.13.1',
    now: 1000,
  });
  const file = (n) => out.files.find((f) => f.name === n);
  const parse = (n) => JSON.parse(file(n).data);
  const names = out.files.map((f) => f.name);
  check('文件齐全', ['manifest.json', 'FORMAT.md', 'creators.json', 'templates.json', 'brands.json', 'blacklist.json', 'settings.json', 'events.json', 'images/img1.png', 'brand-images/bimg.jpg'].every((n) => names.includes(n)) && names.filter((n) => n === 'images/img1.png').length === 1, names);
  const c = parse('creators.json');
  check('数据表：不含收件地址，值都是字符串，带人工接管', !('收件地址' in c.records[0]) && !c.columns.includes('收件地址') && c.records[0].粉丝数 === '1200' && c.records[0].备注 === '' && c.records[0].id === 'r1' && c.takeover['15550001111'].until === 0, c);
  const st = parse('settings.json');
  const all = JSON.stringify(st);
  check('设置：不含凭证和迁移字段，保留其他', !/cli_x|feishuAppSecret"\s*:|"s"|someToken"\s*:|"old"/.test(JSON.stringify(st.settings)) && st.settings.dailyLimit === 40 && st.settings.receivedKeywords === 'received' && st.settings.followUpWaits[0].value === 2 && !('brands' in st.settings) && st.excludedKeys.includes('feishuAppSecret') && st.excludedKeys.includes('someToken'), all);
  const t = parse('templates.json');
  check('话术：保留编号、图片映射、参考素材', t.seq === 5 && t.items[0].id === 'T1' && t.items[1].purposeName === '参考素材' && t.imageFiles.img1 === 'images/img1.png' && !('customPurposes' in t), t);
  const b = parse('blacklist.json');
  check('黑名单和拒绝词', b.phones[0].phone === '15550002222' && b.refusalKeywordList.join('|') === 'stop|不需要', b);
  const m = parse('manifest.json');
  check('清单：版本、时间、记录数、缺失图片', m.pluginVersion === '0.13.1' && m.exportedAtMs === 1000 && m.files['creators.json'].records === 1 && m.files['events.json'].records === 2 && m.files['images/'].files === 1 && m.missingImages.join() === 'gone', m);
  check('事件按时间排序', parse('events.json').events.map((e) => e.at).join() === '1,2' && parse('brands.json').imageFiles.bimg === 'brand-images/bimg.jpg');
  check('计数', out.counts.creators === 1 && out.counts.templates === 2 && out.counts.blacklist === 1 && out.counts.brands === 1 && out.counts.missingImages === 1, out.counts);
  check('数据表：新列和合作流程状态', ['意向', '来源', '亚马逊主页', '合作政策', '审核备注', '下单时间', '收货时间'].every((col) => c.columns.includes(col) && c.records[0][col] === '') && c.stageAt['15550001111'].stage === '已下单' && c.receipt['15550001111'].days.join() === '3,6,10' && !('junk' in c.receipt['15550001111']) && m.formatVersion === 5, c);
  const total = 9;
  console.log(`desktop-export.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
