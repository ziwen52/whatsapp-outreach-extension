// AI 的公共部分（不联网）：接口配置、API Key 的读写、调用次数和 token 用量、解析 JSON。
// 真正发请求在 background/ai.js（所有 AI 请求只在后台发出）。只支持 OpenAI 兼容接口（v0.14.0 起，下一步接入 MiniMax）。
// v0.14.0 删除了 AI 意图识别、AI 建议、AI 草稿、AI 判断记录和用 AI 整理文档。
//
// 存储：
//   ai_api_key：API Key，只存在本机 chrome.storage.local，和设置分开存（设置会被很多页面读取），绝不写日志。
//   ai_state：{ usage: { month, monthCount, monthInput, monthOutput, day, dayCount } }
import { KEYS, get, set, update } from './storage.js';

const DEFAULT_STATE = Object.freeze({ usage: {} });
/** v0.14.0 删掉的 ai_state 字段（AI 建议、AI 判断记录），升级时清掉（background/migrate.js）。 */
export const REMOVED_AI_FIELDS = Object.freeze(['suggestions', 'log']);

function normalizeState(raw) {
  const s = { ...DEFAULT_STATE, ...(raw || {}) };
  for (const k of REMOVED_AI_FIELDS) delete s[k];
  if (!s.usage || typeof s.usage !== 'object') s.usage = {};
  return s;
}

export async function getAiState() {
  return normalizeState(await get(KEYS.AI_STATE, null));
}

/** 读-改-写 ai_state：fn(state) 返回要合并的部分和 result。 */
export function patchAiState(fn) {
  return update(KEYS.AI_STATE, null, async (raw) => {
    const s = normalizeState(raw);
    const { result, ...partial } = (await fn(s)) || {};
    return { value: { ...s, ...partial }, result };
  });
}

// ---------- API Key ----------

export async function getApiKey() {
  return String((await get(KEYS.AI_KEY, '')) || '');
}
export function saveApiKey(key) {
  return set(KEYS.AI_KEY, String(key || '').trim());
}
/** 只显示开头和最后 4 位，用于界面提示「已保存」。 */
export function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  return k.length <= 10 ? '••••' : `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

// ---------- 接口配置 ----------

/** 从设置里取出 AI 配置。接口地址和模型都必须填（没有默认值）。 */
export function aiConfig(settings) {
  return {
    endpoint: String(settings?.aiEndpoint || '').trim(),
    model: String(settings?.aiModel || '').trim(),
    enabled: Boolean(settings?.aiEnabled),
    dailyLimit: Math.max(1, Number(settings?.aiDailyLimit) || 200),
    timeoutMs: Math.min(120, Math.max(5, Number(settings?.aiTimeoutSec) || 30)) * 1000,
  };
}

/** 配置缺什么（中文提示），齐了返回空字符串。 */
export function missingConfig(cfg) {
  if (!cfg.endpoint) return '请先填写接口地址';
  if (!cfg.model) return '请先填写模型名称';
  return '';
}

/**
 * 检查接口地址，返回要申请权限的 origin 匹配规则（例如 https://api.anthropic.com/*）。
 * 只接受 https；http 只允许本机（localhost / 127.0.0.1，自己部署的模型）。
 */
export function endpointOrigin(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint || '').trim());
  } catch {
    return { error: '接口地址不是有效的网址' };
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return { error: '接口地址必须是 https:// 开头（本机 localhost 可以用 http://）' };
  if (url.username || url.password) return { error: '接口地址里不要带用户名或密码' };
  return { origin: `${url.protocol}//${url.hostname}/*`, pattern: `${url.protocol}//${url.hostname}/*` };
}

// ---------- 调用次数 ----------

const pad = (n) => String(n).padStart(2, '0');
export const monthKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
export const dayKeyOf = (d = new Date()) => `${monthKey(d)}-${pad(d.getDate())}`;

/** 换月 / 换天时清零。 */
export function currentUsage(usage, now = new Date()) {
  const u = { ...(usage || {}) };
  if (u.month !== monthKey(now)) Object.assign(u, { month: monthKey(now), monthCount: 0, monthInput: 0, monthOutput: 0 });
  if (u.day !== dayKeyOf(now)) Object.assign(u, { day: dayKeyOf(now), dayCount: 0 });
  return u;
}

/** 占用一次调用（超过每日上限返回 false）。 */
export function reserveCall(dailyLimit) {
  return patchAiState((s) => {
    const usage = currentUsage(s.usage);
    if (usage.dayCount >= dailyLimit) return { result: false };
    usage.dayCount += 1;
    usage.monthCount += 1;
    return { usage, result: true };
  });
}

/** 记下这次调用用掉的 token。 */
export function addTokens(input, output) {
  return patchAiState((s) => {
    const usage = currentUsage(s.usage);
    usage.monthInput += Number(input) || 0;
    usage.monthOutput += Number(output) || 0;
    return { usage };
  });
}

// ---------- 解析 ----------

/** 从 AI 的文字回复里取出 JSON（容忍 ```json 代码块、前后多余文字）。 */
export function parseJsonLoose(text) {
  const t = String(text ?? '').trim();
  try {
    return JSON.parse(t);
  } catch {
    /* 继续尝试 */
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      /* 继续尝试 */
    }
  }
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ]) {
    const a = t.indexOf(open);
    const b = t.lastIndexOf(close);
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(t.slice(a, b + 1));
      } catch {
        /* 继续尝试 */
      }
    }
  }
  return null;
}

// ---------- 自测 ----------

export function runSelfTests() {
  const results = [];
  const check = (name, cond) => results.push({ name, ok: Boolean(cond) });
  check('解析纯 JSON', parseJsonLoose('{"a":1}')?.a === 1);
  check('解析代码块', parseJsonLoose('好的\n```json\n{"a":2}\n```')?.a === 2);
  check('解析前后有文字', parseJsonLoose('结果：{"a":3} 完毕')?.a === 3);
  check('解析数组', Array.isArray(parseJsonLoose('[{"a":1}]')));
  check('解析失败返回 null', parseJsonLoose('没有 json') === null);
  check('https 地址', endpointOrigin('https://api.example.com/v1/chat/completions').origin === 'https://api.example.com/*');
  check('http 只允许本机', Boolean(endpointOrigin('http://example.com/v1').error) && !endpointOrigin('http://localhost:11434/v1/chat/completions').error);
  check('无效网址', Boolean(endpointOrigin('abc').error));
  const u = currentUsage({ month: '2000-01', monthCount: 9, day: '2000-01-01', dayCount: 5 }, new Date(2026, 11, 6));
  check('换月清零', u.month === '2026-12' && u.monthCount === 0 && u.dayCount === 0);
  check('同一天保留', currentUsage({ month: '2026-12', monthCount: 3, monthInput: 1, monthOutput: 1, day: '2026-12-06', dayCount: 2 }, new Date(2026, 11, 6)).dayCount === 2);
  check('配置：没有默认地址和模型，缺了要提示', aiConfig({}).endpoint === '' && aiConfig({}).dailyLimit === 200 && missingConfig(aiConfig({})) === '请先填写接口地址' && missingConfig(aiConfig({ aiEndpoint: 'https://x/v1', aiModel: '' })) === '请先填写模型名称' && missingConfig(aiConfig({ aiEndpoint: 'https://x/v1', aiModel: 'm' })) === '');
  check('Key 打码', maskKey('sk-1234567890abcd') === 'sk-1••••abcd');
  check('旧的 AI 建议和判断记录读取时去掉', !('log' in normalizeState({ usage: {}, suggestions: [1], log: [1] })) && !('suggestions' in normalizeState({ suggestions: [] })));
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}`);
  console.log(failed.length ? `失败 ${failed.length} 项` : `全部通过（${results.length} 项）`);
  return failed.length === 0;
}
