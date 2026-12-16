// 飞书电子表格数据源（普通电子表格，不是多维表格）。接口与 local.js 完全相同：
//   listAll()、listPending()、addRecords(rows)、updateRecord(id, fields)、deleteRecords(ids)、onChange(callback)
//
// - 所有飞书请求都在后台（service worker）发出；扩展页面里调用时通过消息 ds:feishu 转给后台执行。
// - 表格第一行是表头，按列名找到每一列（不写死列号）；表头必须有「手机号」「状态」，其他列可选（没有的列不读不写）。
// - 记录 id = 「行号:手机号」：行号用来定位，手机号用来校验。写入前先确认该行的手机号没变；
//   如果有人插入或删除了行，就按手机号重新定位；找不到或有多行同号时拒绝写入，绝不写错行。
// - 写入串行（锁 wa-outreach:feishu-write），失败重试 3 次（只重试网络错误、限流、服务端错误）。
// - 令牌（tenant_access_token）和过期时间存在 chrome.storage.local，剩余不到 30 分钟或已过期就自动重新获取；
//   接口返回令牌无效时也重新获取并重试一次。凭证和令牌不写日志。
//
// 接口均已对照飞书开放平台文档核对：
//   令牌   POST /open-apis/auth/v3/tenant_access_token/internal        { app_id, app_secret } → tenant_access_token, expire（秒）
//   工作表 GET  /open-apis/sheets/v3/spreadsheets/:spreadsheet_token/sheets/query → data.sheets[]
//   读取   GET  /open-apis/sheets/v2/spreadsheets/:spreadsheetToken/values/:range → data.valueRange.values
//   写入   POST /open-apis/sheets/v2/spreadsheets/:spreadsheetToken/values_batch_update { valueRanges: [{ range, values }] }
//   追加   POST /open-apis/sheets/v2/spreadsheets/:spreadsheetToken/values_append?insertDataOption=INSERT_ROWS { valueRange }
//   知识库 GET  /open-apis/wiki/v2/spaces/get_node?token=<节点token> → data.node.obj_token（表格真实 token）、obj_type
//          知识库（/wiki/）链接里的 token 是节点 token，不是表格 token，要先用它换成 obj_token 再调用表格接口。
//   加列   POST /open-apis/sheets/v2/spreadsheets/:spreadsheet_token/dimension_range
//          { dimension: { sheetId, majorDimension: 'COLUMNS', length } } → data.addCount（「增加行列」：只能加在最后，单次最多 5000）
//          权限（任选其一，都要以「应用身份」开通）：查看、评论、编辑和管理电子表格（sheets:spreadsheet）/
//          查看、评论、编辑和管理云空间中所有文件（drive:drive）；表格里还要给应用「可编辑」。
//          工作表现有列数来自 sheets/query 的 grid_properties.column_count。
//
// 自动补列（v0.18.2，ensureColumns）：连接时读表头，缺的可选列追加到「有内容的最后一列」之后
// （列数不够先用「增加行列」加），只写第一行的表头文字；不移动、不改名、不删除已有列，不动数据行。
// 和标准列名只差空格、大小写、全角半角的表头（colKey 相同）直接当作这一列读写，不再新增。
import { KEYS, get, set, withLock, getSettings, onKeyChanged } from '../shared/storage.js';
import { COLUMNS, REQUIRED_COLUMNS, STATUS, normalizeStatus, colKey } from './schema.js';
import { normalizePhone } from '../shared/phone.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('飞书');

const API = 'https://open.feishu.cn/open-apis';
const TOKEN_REFRESH_BEFORE_MS = 30 * 60_000;
const WRITE_RETRIES = 3;
const MAX_COLUMNS = 100; // 单次读写最多 100 列
const CACHE_MS = 3000; // 读取结果短暂缓存，减少队列连续读取时的请求
const POLL_MS = 60_000; // 扩展页面里每分钟刷新一次（别人在飞书里改了表格也能看到）
const RPC_TIMEOUT_MS = 120_000;
const WRITE_LOCK = 'wa-outreach:feishu-write';
const TOKEN_LOCK = 'wa-outreach:feishu-token';

const IN_BACKGROUND =
  Boolean(globalThis.__WA_FEISHU_DIRECT__) ||
  (typeof ServiceWorkerGlobalScope !== 'undefined' && globalThis instanceof ServiceWorkerGlobalScope);

/** 飞书相关错误（message 是给用户看的中文提示）。 */
export class FeishuError extends Error {
  constructor(message, { code = 0, retryable = false, tokenInvalid = false } = {}) {
    super(message);
    this.name = 'FeishuError';
    this.code = code;
    this.retryable = retryable;
    this.tokenInvalid = tokenInvalid;
  }
}

// ---------- 纯函数（可在 Node 里自测） ----------

/**
 * 解析电子表格链接：
 * - https://xxx.feishu.cn/sheets/<表格token>?sheet=<工作表ID>    → { kind: 'sheets', token, sheetId }
 * - https://xxx.feishu.cn/wiki/<节点token>?sheet=<工作表ID>      → { kind: 'wiki', token: 节点token, sheetId }
 *   （知识库链接要先通过 get_node 换成表格真实 token，见 resolveSpreadsheet）
 * 工作表 ID 来自 sheet= 参数，没有时为空（使用第一个工作表）。
 */
export function parseSheetUrl(url) {
  const text = String(url ?? '').trim();
  if (!text) throw new FeishuError('请填写飞书电子表格链接');
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new FeishuError('电子表格链接格式不对：请从浏览器地址栏复制完整链接，形如 https://xxx.feishu.cn/sheets/XXXX');
  }
  const sheetId = u.searchParams.get('sheet') || '';
  const sheets = /\/sheets\/([A-Za-z0-9]+)/.exec(u.pathname);
  if (sheets) return { kind: 'sheets', token: sheets[1], sheetId };
  const wiki = /\/wiki\/([A-Za-z0-9]+)/.exec(u.pathname);
  if (wiki) return { kind: 'wiki', token: wiki[1], sheetId };
  if (/\/base\//.test(u.pathname)) throw new FeishuError('这是多维表格的链接，本插件只支持普通电子表格');
  throw new FeishuError('电子表格链接格式不对：链接里要有 /sheets/ 或 /wiki/ 这一段，形如 https://xxx.feishu.cn/sheets/XXXX?sheet=YYYY');
}

/** 列号（从 1 开始）→ 列字母：1→A，27→AA。 */
export function colLetter(n) {
  let s = '';
  let x = n;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

/** 单元格的值 → 文字。长号码在飞书里可能是数字；带链接 / @ 的单元格是分段数组。 */
export function cellText(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toFixed(0) : String(v);
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (Array.isArray(v)) return v.map((seg) => (typeof seg === 'string' ? seg : cellText(seg?.text ?? seg?.link ?? ''))).join('');
  if (typeof v === 'object') return cellText(v.text ?? v.link ?? '');
  return String(v);
}

/**
 * 表头 → { index: { 列名: 列位置（从 0 开始） }, missing: [缺少的必需列], optionalMissing: [缺少的可选列],
 *          aliases: [{ col: 标准列名, header: 表头原文, index }] }。
 * 先按列名精确匹配；没匹配上的标准列再找 colKey 相同的表头（名字相近的列，v0.18.2），一个表头只用一次。
 */
export function mapHeader(row) {
  const index = {};
  const used = new Set();
  const cells = (row || []).map((cell) => cellText(cell).trim());
  cells.forEach((name, i) => {
    if (COLUMNS.includes(name) && !(name in index)) {
      index[name] = i;
      used.add(i);
    }
  });
  const aliases = [];
  for (const col of COLUMNS) {
    if (col in index) continue;
    const i = cells.findIndex((name, j) => name && !used.has(j) && colKey(name) === colKey(col));
    if (i < 0) continue;
    index[col] = i;
    used.add(i);
    aliases.push({ col, header: cells[i], index: i });
  }
  return {
    index,
    aliases,
    missing: REQUIRED_COLUMNS.filter((c) => !(c in index)),
    optionalMissing: COLUMNS.filter((c) => !(c in index) && !REQUIRED_COLUMNS.includes(c)),
  };
}

/**
 * 自动补列的计划（v0.18.2）：缺的可选列从「任何一行有内容的最后一列」后面开始放（右边有没表头的数据也不会被占用），
 * 工作表列数不够时先加列。返回 { columns, start（从 0 开始）, addCols, error }。
 */
export function planColumns(values, header, colCount, maxColumns = MAX_COLUMNS) {
  const columns = [...(header?.optionalMissing || [])];
  let last = -1;
  for (const row of values || []) {
    for (let j = (row || []).length - 1; j > last; j -= 1) {
      if (cellText(row[j]).trim()) {
        last = j;
        break;
      }
    }
  }
  const start = last + 1;
  const end = start + columns.length;
  if (columns.length && end > maxColumns) return { columns, start, addCols: 0, error: `加上之后表格会有 ${end} 列，插件最多读写 ${maxColumns} 列：请删掉表格右边用不到的列后再试` };
  return { columns, start, addCols: Math.max(0, end - (Number(colCount) || 0)), error: '' };
}

/** 自动加列失败时附上的权限说明。 */
export const COLUMNS_SCOPE_HINT =
  '自动加列需要：在飞书开放平台给应用以「应用身份」开通「查看、评论、编辑和管理电子表格」（sheets:spreadsheet）或「查看、评论、编辑和管理云空间中所有文件」（drive:drive），创建版本并发布；并在表格右上角「…」→「添加文档应用」里给应用「可编辑」权限。'

export function makeId(row, phone) {
  return `${row}:${phone}`;
}

export function parseId(id) {
  const m = /^(\d+):(.*)$/.exec(String(id));
  if (!m) throw new FeishuError(`无效的记录 id：${id}`);
  return { row: Number(m[1]), phone: m[2] };
}

/** 表格数据（含表头行）→ 记录。手机号为空的行跳过；状态规范化（空视为「未建联」，自定义状态原样保留）。 */
export function rowsToRecords(values, headerIndex, { defaultCountryCode = '' } = {}) {
  const records = [];
  for (let i = 1; i < values.length; i += 1) {
    const cells = values[i] || [];
    const rawPhone = cellText(cells[headerIndex.手机号]).trim();
    if (!rawPhone) continue;
    const row = i + 1;
    const record = { id: '', createdAt: row };
    for (const col of COLUMNS) record[col] = cellText(cells[headerIndex[col]]).trim();
    record.手机号 = normalizePhone(rawPhone, { defaultCountryCode }).phone || rawPhone;
    record.状态 = normalizeStatus(record.状态);
    record.id = makeId(row, record.手机号);
    records.push(record);
  }
  return records;
}

/** 最后一行有内容的行号（从 1 开始；只有表头时为 1）。 */
export function lastFilledRow(values) {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    if ((values[i] || []).some((c) => cellText(c).trim() !== '')) return i + 1;
  }
  return 1;
}

const TOKEN_INVALID_CODES = new Set([99991663, 99991661, 99991668, 20005, 20013]);
const PERMISSION_CODES = new Set([1310213, 90213, 91403, 90303]);
const SCOPE_CODES = new Set([99991672, 99991679, 20068]);
const NOT_FOUND_CODES = new Set([1310214, 90214, 1310249, 90304, 90305, 91402]);
const SHEET_CODES = new Set([90206, 90211, 90215]);
const RETRYABLE_CODES = new Set([90217, 90235, 90242, 99991400, 1000004, 1000005, 1315201, 1315203, 1315210, 20050]);

export const MESSAGES = Object.freeze({
  PERMISSION: '应用没有这个表格的权限：请打开飞书表格，点右上角「…」→「…更多」→「添加文档应用」，把你的应用加进来并给「可编辑」权限。',
  SCOPE:
    '应用的接口权限没开通或版本没发布：请在飞书开放平台给应用以「应用身份」开通「查看、评论、编辑和管理电子表格」（sheets:spreadsheet）权限（注意不是「用户身份」），然后创建版本并发布。',
  NOT_FOUND: '找不到这个电子表格（链接不对或表格已被删除）：请检查设置里的电子表格链接。',
  SHEET: '找不到工作表：请检查链接里的 sheet= 参数，或去掉它使用第一个工作表。',
  WIKI_PERMISSION:
    '应用没有这个知识库页面的权限：请打开这个页面，点右上角「…」→「…更多」→「添加文档应用」，把你的应用加进来并给「可编辑」权限（需要你是页面所有者或有管理权限）。',
  WIKI_SCOPE:
    '读取知识库链接需要额外的接口权限：请在飞书开放平台给应用以「应用身份」开通「查看知识空间节点信息」（wiki:node:read）或「查看知识库」（wiki:wiki:readonly）——权限列表里「权限类型」要显示「应用身份」，只开「用户身份」不行——然后创建版本并发布。',
  WIKI_NOT_FOUND: '找不到这个知识库页面（链接不对或页面已被删除）：请检查设置里的链接。',
  BUSY: '飞书暂时繁忙或请求太频繁，稍后会自动重试。',
});

/** 表格接口的错误码 → 中文提示。 */
export function describeApiError(code, msg, httpStatus) {
  if (TOKEN_INVALID_CODES.has(code) || (httpStatus === 401 && !PERMISSION_CODES.has(code))) {
    return new FeishuError(`飞书令牌无效（${code}）`, { code, tokenInvalid: true });
  }
  if (PERMISSION_CODES.has(code) || httpStatus === 403) return new FeishuError(MESSAGES.PERMISSION, { code });
  if (SCOPE_CODES.has(code)) return new FeishuError(MESSAGES.SCOPE, { code });
  if (NOT_FOUND_CODES.has(code)) return new FeishuError(MESSAGES.NOT_FOUND, { code });
  if (SHEET_CODES.has(code)) return new FeishuError(MESSAGES.SHEET, { code });
  if (RETRYABLE_CODES.has(code) || httpStatus === 429 || httpStatus >= 500) return new FeishuError(`${MESSAGES.BUSY}（${code || httpStatus}）`, { code, retryable: true });
  if (code === 90202) return new FeishuError('读写范围格式不对（插件内部错误，请导出日志反馈）', { code });
  return new FeishuError(`飞书返回错误（${code}）：${msg || '未知错误'}`, { code });
}

/** 获取令牌接口的错误码 → 中文提示。 */
export function describeTokenError(code, msg) {
  if ([10015, 20002, 20130].includes(code)) return new FeishuError('App Secret 不对：请在飞书开放平台「凭证与基础信息」里复制最新的 App Secret（重置过要用新的）', { code });
  if ([10005, 50003, 20048].includes(code)) return new FeishuError('App ID 不对或应用不存在：请检查设置里的 App ID（形如 cli_xxx）', { code });
  if ([10014, 20069].includes(code)) return new FeishuError('应用不可用：请确认应用版本已发布、已被管理员启用，且没有停用', { code });
  if (code === 20009) return new FeishuError('应用没有安装到你的企业：请让管理员在飞书管理后台安装 / 启用这个应用', { code });
  if (RETRYABLE_CODES.has(code)) return new FeishuError(`${MESSAGES.BUSY}（${code}）`, { code, retryable: true });
  return new FeishuError(`获取飞书令牌失败（${code}）：${msg || '未知错误'}`, { code });
}

// ---------- 网络请求 ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout?.(30_000) });
  } catch (err) {
    throw new FeishuError(`连不上飞书服务器：${err?.name === 'TimeoutError' ? '30 秒没有响应' : err?.message || err}`, { retryable: true });
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new FeishuError(`飞书返回了无法识别的内容（HTTP ${res.status}）`, { retryable: res.status >= 500 || res.status === 429 });
  }
  return { status: res.status, body: body || {} };
}

async function requestToken(cfg) {
  const { body } = await fetchJson(`${API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  });
  if (body.code !== 0 || !body.tenant_access_token) throw describeTokenError(body.code, body.msg);
  const expire = Number(body.expire) > 0 ? Number(body.expire) : 7200;
  log.step('获取飞书令牌', { result: `有效期 ${Math.round(expire / 60)} 分钟` });
  return { token: body.tenant_access_token, expireAt: Date.now() + expire * 1000, appId: cfg.appId };
}

/** 取令牌：存储里的令牌剩余不到 30 分钟、已过期、换了应用或 force 时重新获取。 */
async function getToken(cfg, { force = false } = {}) {
  return withLock(TOKEN_LOCK, async () => {
    const saved = await get(KEYS.FEISHU_TOKEN, null);
    if (!force && saved?.token && saved.appId === cfg.appId && saved.expireAt - Date.now() > TOKEN_REFRESH_BEFORE_MS) return saved.token;
    const fresh = await requestToken(cfg);
    await set(KEYS.FEISHU_TOKEN, fresh);
    return fresh.token;
  });
}

/** 调用飞书接口；令牌无效时重新获取并重试一次。 */
async function api(cfg, method, path, { query, body } = {}) {
  const url = `${API}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getToken(cfg, { force: attempt > 0 });
    const res = await fetchJson(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.body.code === 0) return res.body.data || {};
    const err = describeApiError(res.body.code, res.body.msg, res.status);
    if (err.tokenInvalid && attempt === 0) {
      log.step('飞书令牌无效，重新获取后重试', { level: 'warn', result: `错误码 ${res.body.code}` });
      continue;
    }
    throw err;
  }
  throw new FeishuError('飞书令牌重新获取后仍然无效，请检查 App ID 和 App Secret');
}

async function withRetry(what, fn) {
  for (let i = 0; ; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!err?.retryable || i >= WRITE_RETRIES) throw err;
      log.step(`${what}失败，${i + 1} 秒后重试（第 ${i + 1} 次）`, { level: 'warn', result: err.message });
      await sleep(1000 * (i + 1));
    }
  }
}

// ---------- 配置与读取 ----------

// 测试 / 迁移时使用表单里的配置（还没保存到设置）
let configOverride = null;

async function withConfig(cfg, fn) {
  const prev = configOverride;
  configOverride = cfg;
  try {
    return await fn();
  } finally {
    configOverride = prev;
  }
}

/** 读取飞书配置。override：设置页「测试连接」时直接用表单里的值（还没保存）。 */
async function loadConfig(override) {
  if (!override && configOverride) return configOverride;
  const s = override ? { ...(await getSettings()), ...override } : await getSettings();
  const appId = String(s.feishuAppId ?? '').trim();
  const appSecret = String(s.feishuAppSecret ?? '').trim();
  if (!appId || !appSecret) throw new FeishuError('请在设置里填写飞书 App ID 和 App Secret');
  const link = parseSheetUrl(s.feishuSheetUrl);
  const cfg = { appId, appSecret, spreadsheet: link.token, sheetId: link.sheetId, wikiNode: '' };
  if (link.kind === 'wiki') {
    cfg.wikiNode = link.token;
    cfg.spreadsheet = await resolveSpreadsheet(cfg, link.token);
  }
  return cfg;
}

/**
 * 知识库节点 token → 表格真实 token（GET /wiki/v2/spaces/get_node，obj_type 默认 wiki）。
 * 结果存在 chrome.storage.local（同一个节点对应的表格不会变；该接口限 100 次/分钟），force 时重新查询。
 */
async function resolveSpreadsheet(cfg, nodeToken, { force = false } = {}) {
  const cached = await get(KEYS.FEISHU_WIKI, {});
  if (!force && cached[nodeToken]?.objToken) return cached[nodeToken].objToken;
  let data;
  try {
    data = await api(cfg, 'GET', '/wiki/v2/spaces/get_node', { query: { token: nodeToken } });
  } catch (err) {
    if (err.code === 131006 || err.message === MESSAGES.PERMISSION) throw new FeishuError(MESSAGES.WIKI_PERMISSION, { code: err.code });
    if (err.code === 131005 || err.code === 131002) throw new FeishuError(MESSAGES.WIKI_NOT_FOUND, { code: err.code });
    if (err.message === MESSAGES.SCOPE) throw new FeishuError(MESSAGES.WIKI_SCOPE, { code: err.code });
    throw err;
  }
  const node = data.node || {};
  if (node.obj_type !== 'sheet' || !node.obj_token) {
    const kind = { bitable: '多维表格', docx: '文档', doc: '文档', mindnote: '思维导图', file: '文件', slides: '幻灯片' }[node.obj_type] || node.obj_type || '未知类型';
    throw new FeishuError(`这个知识库页面是「${kind}」，不是电子表格。请换成知识库里电子表格页面的链接。`);
  }
  await set(KEYS.FEISHU_WIKI, { ...cached, [nodeToken]: { objToken: node.obj_token, title: node.title || '', at: Date.now() } });
  log.step('知识库链接换成表格', { result: `「${node.title || ''}」` });
  return node.obj_token;
}

async function sheetInfo(cfg) {
  const data = await api(cfg, 'GET', `/sheets/v3/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/sheets/query`);
  const sheets = (data.sheets || []).filter((s) => !s.resource_type || s.resource_type === 'sheet');
  const sheet = cfg.sheetId ? sheets.find((s) => s.sheet_id === cfg.sheetId) : sheets.slice().sort((a, b) => a.index - b.index)[0];
  if (!sheet) throw new FeishuError(cfg.sheetId ? MESSAGES.SHEET : '这个表格里没有可用的工作表');
  const gp = sheet.grid_properties || sheet;
  return { sheetId: sheet.sheet_id, title: sheet.title || '', rowCount: Number(gp.row_count) || 1, colCount: Number(gp.column_count) || COLUMNS.length };
}

/** 读整张工作表（表头 + 数据），校验表头。 */
async function readTable(cfg) {
  const info = await sheetInfo(cfg);
  const cols = Math.min(Math.max(info.colCount, 1), MAX_COLUMNS);
  const range = `${info.sheetId}!A1:${colLetter(cols)}${Math.max(info.rowCount, 1)}`;
  const data = await api(cfg, 'GET', `/sheets/v2/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/values/${encodeURIComponent(range)}`, {
    query: { valueRenderOption: 'ToString', dateTimeRenderOption: 'FormattedString' },
  });
  const values = data.valueRange?.values || [];
  const header = mapHeader(values[0] || []);
  if (header.missing.length) {
    throw new FeishuError(
      `表格第一行（表头）缺少这些列：${header.missing.join('、')}。表头必须有「${REQUIRED_COLUMNS.join('」「')}」，其他列可选：${COLUMNS.filter((c) => !REQUIRED_COLUMNS.includes(c)).join('、')}（列的顺序随意）。`,
    );
  }
  const width = Math.max(...Object.values(header.index)) + 1;
  const { defaultCountryCode } = await getSettings();
  return { info, values, header, width, records: rowsToRecords(values, header.index, { defaultCountryCode }) };
}

let cache = null; // { key, at, table }

async function readTableCached(cfg) {
  const key = `${cfg.spreadsheet}|${cfg.sheetId}`;
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.table;
  const table = await readTable(cfg);
  cache = { key, at: Date.now(), table };
  return table;
}

async function afterWrite() {
  cache = null;
  await set(KEYS.FEISHU_REV, Date.now()); // 通知扩展页面刷新
}

/** 只保留已知列，值转成字符串，状态规范化（与 local.js 一致）。 */
function pickFields(fields) {
  const out = {};
  for (const col of COLUMNS) {
    if (fields && Object.hasOwn(fields, col)) out[col] = fields[col] == null ? '' : String(fields[col]);
  }
  if (Object.hasOwn(out, '状态') && out.状态.trim() !== '') out.状态 = normalizeStatus(out.状态);
  return out;
}

const clone = (x) => JSON.parse(JSON.stringify(x));

// 自动补列后通知我（后台启动时由 service-worker 设成 coop.notify，避免这里引用 coop 造成循环依赖）
let columnsNotifier = null;
export function setColumnsNotifier(fn) {
  columnsNotifier = typeof fn === 'function' ? fn : null;
}

/** 只写第一行的表头文字（一格一个 range，和写数据一样）。 */
async function writeHeaderCells(cfg, sheetId, cells) {
  const valueRanges = cells.map(({ index, text }) => {
    const letter = colLetter(index + 1);
    return { range: `${sheetId}!${letter}1:${letter}1`, values: [[text]] };
  });
  if (valueRanges.length) await api(cfg, 'POST', `/sheets/v2/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/values_batch_update`, { body: { valueRanges } });
}

// ---------- 实现（只在后台执行） ----------

const impl = {
  async listAll() {
    const cfg = await loadConfig();
    return clone((await readTableCached(cfg)).records);
  },

  /**
   * 自动补齐缺少的列（v0.18.2）。reason：启动 / 测试连接 / 数据表 等，只写日志。override：设置页表单里的配置。
   * 开关关着时只检查不加。失败不抛错，结果（加了哪些、还缺哪些、原因、名字相近的列）存进 feishu_columns 并返回。
   */
  async ensureColumns(reason = '', override) {
    const s = override ? { ...(await getSettings()), ...override } : await getSettings();
    const cfg = await loadConfig(override);
    const sheetKey = `${cfg.spreadsheet}|${cfg.sheetId}`;
    const result = await withLock(WRITE_LOCK, async () => {
      const out = { at: Date.now(), sheet: sheetKey, added: [], missing: [], error: '', aliases: [], disabled: s.feishuAutoColumns === false };
      try {
        await withRetry('补齐飞书表格的列', async () => {
          const table = await readTable(cfg);
          out.aliases = table.header.aliases.map(({ col, header }) => ({ col, header }));
          const plan = planColumns(table.values, table.header, table.info.colCount);
          out.missing = plan.columns;
          if (!plan.columns.length || out.disabled) return;
          if (plan.error) throw new FeishuError(plan.error);
          if (plan.addCols) {
            await api(cfg, 'POST', `/sheets/v2/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/dimension_range`, {
              body: { dimension: { sheetId: table.info.sheetId, majorDimension: 'COLUMNS', length: plan.addCols } },
            });
            cache = null;
          }
          await writeHeaderCells(cfg, table.info.sheetId, plan.columns.map((text, i) => ({ index: plan.start + i, text })));
          out.added = plan.columns;
          out.missing = [];
          await afterWrite();
        });
      } catch (err) {
        out.error = err?.message || String(err);
      }
      return out;
    });
    await set(KEYS.FEISHU_COLUMNS, result);
    if (result.added.length) {
      const text = `已在飞书表格加了 ${result.added.length} 列：${result.added.join('、')}`;
      log.step('自动补齐飞书表格的列', { result: `${reason ? `${reason}：` : ''}${text}` });
      await columnsNotifier?.('feishu:columns', '飞书表格已补齐缺少的列', text);
    } else if (result.error && result.missing.length) {
      log.step('自动补齐飞书表格的列失败', { level: 'warn', result: `${reason ? `${reason}：` : ''}缺 ${result.missing.join('、')}；${result.error}` });
    }
    return { ...result, scopeHint: result.error ? COLUMNS_SCOPE_HINT : '' };
  },

  /** 名字相近的列改成标准名字（只改这一格表头文字；表头已经变了就不改）。 */
  async renameHeader(col, header) {
    if (!COLUMNS.includes(col)) throw new FeishuError(`不认识的列名：${col}`);
    const cfg = await loadConfig();
    await withLock(WRITE_LOCK, async () => {
      const table = await readTable(cfg);
      const a = table.header.aliases.find((x) => x.col === col && x.header === header);
      if (!a) throw new FeishuError(`表格里的「${header}」已经变了（可能有人改过表头），请刷新后再看`);
      await writeHeaderCells(cfg, table.info.sheetId, [{ index: a.index, text: col }]);
      await afterWrite();
    });
    log.step('飞书表头改成标准名字', { result: `「${header}」→「${col}」` });
    return impl.ensureColumns('改成标准名字');
  },

  /** 表格缺少的可选列（只读，不加）。 */
  async missingColumns() {
    const cfg = await loadConfig();
    return [...(await readTableCached(cfg)).header.optionalMissing];
  },

  async listPending() {
    return (await impl.listAll()).filter((r) => r.状态 === STATUS.PENDING);
  },

  /** 追加到表格末尾。按手机号去重（表里已有的跳过），重试时也不会重复追加。返回新增的记录。 */
  async addRecords(rows) {
    const cfg = await loadConfig();
    const incoming = (rows || []).map(pickFields).filter((r) => String(r.手机号 ?? '').trim());
    if (!incoming.length) return [];
    return withLock(WRITE_LOCK, () =>
      withRetry('追加到飞书表格', async () => {
        const table = await readTable(cfg);
        const existing = new Set(table.records.map((r) => r.手机号));
        const toAdd = [];
        for (const r of incoming) {
          const phone = normalizePhone(r.手机号, { defaultCountryCode: (await getSettings()).defaultCountryCode }).phone || r.手机号;
          if (existing.has(phone)) continue;
          existing.add(phone);
          toAdd.push({ ...r, 手机号: phone, 状态: r.状态 || STATUS.PENDING });
        }
        if (!toAdd.length) return [];
        const start = lastFilledRow(table.values) + 1;
        const end = start + toAdd.length - 1;
        const values = toAdd.map((r) => {
          const line = new Array(table.width).fill('');
          for (const col of COLUMNS) if (col in table.header.index) line[table.header.index[col]] = r[col] ?? '';
          return line;
        });
        const data = await api(cfg, 'POST', `/sheets/v2/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/values_append`, {
          query: { insertDataOption: 'INSERT_ROWS' },
          body: { valueRange: { range: `${table.info.sheetId}!A${start}:${colLetter(table.width)}${end}`, values } },
        });
        const m = /!([A-Z]+)(\d+):/.exec(data.updates?.updatedRange || data.tableRange || '');
        const firstRow = m ? Number(m[2]) : start;
        await afterWrite();
        log.step('追加到飞书表格', { result: `${toAdd.length} 行，从第 ${firstRow} 行开始` });
        return toAdd.map((r, i) => {
          const rec = { createdAt: firstRow + i };
          for (const col of COLUMNS) rec[col] = r[col] ?? '';
          rec.id = makeId(firstRow + i, rec.手机号);
          return rec;
        });
      }),
    );
  },

  /** 更新一行：先确认行号对应的手机号没变，变了就按手机号重新定位；无法确定时拒绝写入。 */
  async updateRecord(id, fields) {
    const patch = pickFields(fields);
    if (Object.hasOwn(patch, '状态') && patch.状态.trim() === '') throw new Error('状态不能为空');
    const { row, phone } = parseId(id);
    const cfg = await loadConfig();
    return withLock(WRITE_LOCK, () =>
      withRetry('写入飞书表格', async () => {
        const table = await readTable(cfg);
        let rec = table.records.find((r) => r.createdAt === row);
        if (!rec || rec.手机号 !== phone) {
          const same = table.records.filter((r) => r.手机号 === phone);
          if (!same.length) throw new FeishuError(`飞书表格里找不到号码 ${phone}（可能被删除或改了号码），没有写入。`);
          if (same.length > 1) {
            throw new FeishuError(`飞书表格里有 ${same.length} 行的号码都是 ${phone}，无法确定写哪一行，没有写入。请先在表格里删除重复的行。`);
          }
          rec = same[0];
          log.step('表格行有变动，按手机号重新定位', { phone, level: 'warn', result: `第 ${row} 行 → 第 ${rec.createdAt} 行` });
        }
        const target = rec.createdAt;
        // 表格里没有的可选列不写（例如没有「发送时间」列）
        const valueRanges = Object.entries(patch)
          .filter(([col]) => col in table.header.index)
          .map(([col, value]) => {
          const letter = colLetter(table.header.index[col] + 1);
          return { range: `${table.info.sheetId}!${letter}${target}:${letter}${target}`, values: [[value]] };
        });
        if (valueRanges.length) {
          await api(cfg, 'POST', `/sheets/v2/spreadsheets/${encodeURIComponent(cfg.spreadsheet)}/values_batch_update`, { body: { valueRanges } });
          await afterWrite();
        }
        const updated = { ...rec, ...patch };
        updated.id = makeId(target, updated.手机号);
        // 表格里没有的列没写进去：告诉调用方（例如缺少跟进所需的列时不安排跟进）
        updated.skippedColumns = Object.keys(patch).filter((col) => !(col in table.header.index));
        // 改之前的状态 / 阶段 / 合作阶段（index.js 据此写日志）
        updated.previous = { 状态: rec.状态 ?? '', 阶段: rec.阶段 ?? '', 合作阶段: rec.合作阶段 ?? '', 主页审核: rec.主页审核 ?? '', 视频审核: rec.视频审核 ?? '', 报名审核: rec.报名审核 ?? '' };
        log.step('写入飞书表格', { phone: updated.手机号, result: `第 ${target} 行：${Object.keys(patch).join('、')}` });
        return updated;
      }),
    );
  },

  async deleteRecords() {
    throw new FeishuError('飞书数据源不能在插件里删除行（避免删错行），请直接在飞书表格里删除。');
  },

  // ---- 设置页工具 ----

  /** 测试连接：强制重新获取令牌（校验 App ID / Secret），读取表格。 */
  async testConnection(override) {
    const cfg = await loadConfig(override);
    await getToken(cfg, { force: true });
    if (cfg.wikiNode) cfg.spreadsheet = await resolveSpreadsheet(cfg, cfg.wikiNode, { force: true });
    let table = await readTable(cfg);
    // 连上了就顺便补列（v0.18.2；开关关着时只检查）
    const columns = await withConfig(cfg, () => impl.ensureColumns('测试连接', override));
    if (columns.added.length) table = await readTable(cfg);
    const pending = table.records.filter((r) => r.状态 === STATUS.PENDING);
    log.step('测试飞书连接', { result: `共 ${table.records.length} 行，未建联 ${pending.length} 行` });
    return {
      title: table.info.title,
      sheetId: table.info.sheetId,
      fromWiki: Boolean(cfg.wikiNode),
      total: table.records.length,
      pending: pending.length,
      firstPhones: pending.slice(0, 3).map((r) => r.手机号),
      missingColumns: table.header.optionalMissing,
      columns,
    };
  },

  /** 测试写入：把第一条未建联行的「备注」改成当前时间（没有「备注」列时写「失败原因」列）。 */
  async testWrite(override) {
    const cfg = await loadConfig(override);
    const table = await readTable(cfg);
    const first = table.records.find((r) => r.状态 === STATUS.PENDING);
    if (!first) throw new FeishuError('表格里没有「未建联」的行，无法测试写入。');
    const column = ['备注', '失败原因', '已发内容'].find((c) => c in table.header.index);
    if (!column) throw new FeishuError('表格里没有「备注」列，无法安全地测试写入（不会去改手机号或状态）。请加一列「备注」后再试。');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const value = `测试写入 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    cache = null;
    // 用表单里的配置写入（还没保存到设置）
    const updated = await withConfig(cfg, () => impl.updateRecord(first.id, { [column]: value }));
    return { row: updated.createdAt, phone: updated.手机号, value, column };
  },

  /** 把本地数据表迁移到飞书：追加到末尾，按手机号去重。 */
  async migrateFromLocal(override) {
    const cfg = await loadConfig(override);
    const local = await import('./local.js');
    const records = await local.listAll();
    const added = await withConfig(cfg, () => impl.addRecords(records));
    log.step('本地数据表迁移到飞书', { result: `本地 ${records.length} 条，新增 ${added.length} 条` });
    return { total: records.length, added: added.length, skipped: records.length - added.length };
  },
};

// ---------- 对外接口 ----------

const RPC_METHODS = new Set(['listAll', 'listPending', 'addRecords', 'updateRecord', 'deleteRecords', 'testConnection', 'testWrite', 'migrateFromLocal', 'missingColumns', 'ensureColumns', 'renameHeader']);

/** 后台收到 ds:feishu 消息时调用。 */
export function handleRpc(method, args) {
  if (!RPC_METHODS.has(method)) throw new Error(`未知的飞书数据源方法：${method}`);
  return impl[method](...(args || []));
}

async function rpc(method, args) {
  if (IN_BACKGROUND) return handleRpc(method, args);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('后台 2 分钟没有响应（飞书数据源）')), RPC_TIMEOUT_MS);
  });
  const res = await Promise.race([chrome.runtime.sendMessage({ type: 'ds:feishu', method, args }), timeout]).finally(() => clearTimeout(timer));
  if (!res?.ok) throw new Error(res?.error || '飞书数据源出错');
  return res.result;
}

export const listAll = () => rpc('listAll', []);
export const listPending = () => rpc('listPending', []);
export const missingColumns = () => rpc('missingColumns', []);
export const ensureColumns = (reason, override) => rpc('ensureColumns', [reason, override]);
export const renameHeader = (col, header) => rpc('renameHeader', [col, header]);
export const addRecords = (rows) => rpc('addRecords', [rows]);
export const updateRecord = (id, fields) => rpc('updateRecord', [id, fields]);
export const deleteRecords = (ids) => rpc('deleteRecords', [ids]);
export const testConnection = (override) => rpc('testConnection', [override]);
export const testWrite = (override) => rpc('testWrite', [override]);
export const migrateFromLocal = (override) => rpc('migrateFromLocal', [override]);

/**
 * 数据变化时回调：后台写入后立即通知；扩展页面里另外每分钟刷新一次（别人在飞书里改了也能看到）。
 * 当前数据源不是飞书时不触发。
 */
export function onChange(callback) {
  if (IN_BACKGROUND) return () => {};
  const offRev = onKeyChanged(KEYS.FEISHU_REV, () => callback());
  const timer = setInterval(async () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const { dataSource } = await getSettings();
    if (dataSource === 'feishu-sheet') callback();
  }, POLL_MS);
  return () => {
    offRev();
    clearInterval(timer);
  };
}

// ---- 自测（纯函数部分；完整读写流程用模拟的飞书服务测试） ----
// 运行方式（在项目根目录）：
//   node -e "import('./datasource/feishu-sheet.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const p1 = parseSheetUrl('https://abc.feishu.cn/sheets/shtcnAbC123?sheet=0b1a2c&from=x');
  check('解析链接（带 sheet=）', p1.kind === 'sheets' && p1.token === 'shtcnAbC123' && p1.sheetId === '0b1a2c', p1);
  const p2 = parseSheetUrl('  https://abc.larksuite.com/sheets/Xyz789  ');
  check('解析链接（没有 sheet=）', p2.token === 'Xyz789' && p2.sheetId === '', p2);
  const err = (fn) => {
    try {
      fn();
      return '';
    } catch (e) {
      return e.message;
    }
  };
  check('多维表格链接报错', err(() => parseSheetUrl('https://abc.feishu.cn/base/bascn1')).includes('多维表格'));
  const p3 = parseSheetUrl('https://abc.feishu.cn/wiki/WikNodeAbc123?sheet=s9&from=from_copylink');
  check('解析知识库链接', p3.kind === 'wiki' && p3.token === 'WikNodeAbc123' && p3.sheetId === 's9', p3);
  check('不是链接报错', err(() => parseSheetUrl('shtcn123')).includes('链接格式不对'));
  check('列字母', colLetter(1) === 'A' && colLetter(11) === 'K' && colLetter(26) === 'Z' && colLetter(27) === 'AA' && colLetter(100) === 'CV');
  check('单元格文字', cellText(8613800138000) === '8613800138000' && cellText([{ text: '张' }, { text: '三' }]) === '张三' && cellText(null) === '');
  const header = mapHeader(['备注', ' 手机号 ', '客户名', '公司', '国家', '话术模板', '状态', '发送时间', '已发内容', '失败原因', '最后回复时间', '其他']);
  check('表头按列名定位', header.missing.length === 0 && header.index.手机号 === 1 && header.index.备注 === 0, header);
  check('表头缺列（只要求手机号和状态）', mapHeader(['手机号', '客户名']).missing.join() === '状态' && mapHeader(['手机号', '状态']).missing.length === 0);
  const recs = rowsToRecords(
    [['手机号', '状态', '客户名'], ['+86 138 0013 8000', '', '张三'], ['', '', '空行'], [14155552671, '已发送', 'Bob']],
    { 手机号: 0, 状态: 1, 客户名: 2 },
  );
  check('行 → 记录（空状态视为未建联，旧状态名自动换新，跳过没有号码的行）', recs.length === 2 && recs[0].id === '2:8613800138000' && recs[0].状态 === STATUS.PENDING && recs[1].状态 === STATUS.SENT && recs[1].id === '4:14155552671', recs);
  check('最后一行', lastFilledRow([['a'], ['b'], [''], []]) === 2);
  const us = rowsToRecords([['手机号', '状态'], ['(415) 555-2671', ''], ['+1 212-555-0100', '']], { 手机号: 0, 状态: 1 }, { defaultCountryCode: '1' });
  check('默认国家区号：美国 10 位号码补 1', us[0].手机号 === '14155552671' && us[1].手机号 === '12125550100', us.map((r) => r.手机号));
  check('错误码：没加文档应用', describeApiError(1310213, 'Permission Fail', 400).message.includes('添加文档应用'));
  check('错误码：令牌无效', describeApiError(99991663, '', 400).tokenInvalid);
  check('错误码：限流可重试', describeApiError(90217, '', 400).retryable);
  check('错误码：App Secret', describeTokenError(10015, '').message.includes('App Secret'));
  // v0.18.2：名字相近的列、自动补列的计划
  check('列名比较：空格、大小写、全角半角', colKey('TK账号') === colKey('TK 账号') && colKey('ｔｋ　账号') === colKey('TK 账号') && colKey('款式／颜色') === colKey('款式/颜色') && colKey('TK 账号') !== colKey('粉丝数'));
  const near = mapHeader(['手机号', '状态', 'TK账号', 'tk 账号', '粉丝数']);
  check('名字相近的列当作标准列，只用一次，精确匹配优先', near.index['TK 账号'] === 2 && near.aliases.length === 1 && near.aliases[0].header === 'TK账号' && !near.optionalMissing.includes('TK 账号') && near.index.粉丝数 === 4, near);
  check('精确匹配的列不算相近', mapHeader(['手机号', '状态', 'TK 账号', 'TK账号']).aliases.length === 0 && mapHeader(['手机号', '状态', 'TK 账号', 'TK账号']).index['TK 账号'] === 2);
  const h2 = mapHeader(['手机号', '状态', '客户名']);
  const plan = planColumns([['手机号', '状态', '客户名'], ['1555', '', 'A', '', '没表头的数据']], h2, 6);
  check('补列：从有内容的最后一列之后开始，列数不够先加', plan.start === 5 && plan.columns.length === h2.optionalMissing.length && plan.addCols === 5 + plan.columns.length - 6 && !plan.error, plan);
  check('补列：不缺就不加', planColumns([COLUMNS], mapHeader(COLUMNS), COLUMNS.length).columns.length === 0 && planColumns([COLUMNS], mapHeader(COLUMNS), COLUMNS.length).addCols === 0);
  check('补列：超过最多列数时报错不加', Boolean(planColumns([['手机号', '状态']], mapHeader(['手机号', '状态']), 2, 10).error));
  const total = 22;
  console.log(`feishu-sheet.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
