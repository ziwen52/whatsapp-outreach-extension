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

// MiniMax 国际版（v0.16.0，2026-12 对照 platform.minimax.io/docs 核对）：OpenAI 兼容 Chat Completions。
// 当前文本模型 MiniMax-M4、MiniMax-M3.1-Flash、MiniMax-M3（M2.x 已在 2026-11-18 下线）。
// M4 / M3.1-Flash 的思考关不掉（thinking disabled 返回 400），只能用 reasoning_effort 调低（默认 max，最慢）；M3 可以 thinking disabled。
// 思考内容在 reasoning_content（reasoning_split: true），content 只有答案；仍然兼容 content 里带 <think>。没有文档写明支持 response_format，不传。
export const MINIMAX_ENDPOINT = 'https://api.minimax.io/v1/chat/completions';
export const MINIMAX_MODELS = Object.freeze(['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M3']);
export const MINIMAX_DEFAULT_MODEL = 'MiniMax-M3.1-Flash';
export const REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const isMiniMaxModel = (model) => /^minimax-/i.test(String(model || ''));
/** 这个模型能不能关闭思考（只有 MiniMax-M3）。 */
export const canDisableThinking = (model) => /^minimax-m3$/i.test(String(model || '').trim());

/** 服务商预设：设置里没选时，按接口地址判断（以前填过别的地址的算自定义）。 */
export function presetOf(settings) {
  const p = String(settings?.aiPreset || '');
  if (p === 'minimax' || p === 'custom') return p;
  const ep = String(settings?.aiEndpoint || '').trim();
  return !ep || ep === MINIMAX_ENDPOINT ? 'minimax' : 'custom';
}

/**
 * MiniMax 模型要额外带的请求参数：思考放进 reasoning_content；思考深度按设置（不传 = 用服务商默认）。
 * 只有 MiniMax-M3 能关闭思考，其他模型选了「关闭」时改用 low（关不掉，避免 400）。
 */
export function reasoningParams(model, effort) {
  if (!isMiniMaxModel(model)) return {};
  const out = { reasoning_split: true };
  const e = String(effort ?? '');
  if (e === 'off') {
    if (canDisableThinking(model)) out.thinking = { type: 'disabled' };
    else out.reasoning_effort = 'low';
  } else if (REASONING_EFFORTS.includes(e) && !canDisableThinking(model)) out.reasoning_effort = e; // M3 不认 reasoning_effort
  return out;
}

/** 从设置里取出 AI 配置。自定义接口的地址和模型必须填；MiniMax 预设地址固定，模型留空用默认。 */
export function aiConfig(settings) {
  const preset = presetOf(settings);
  const model = String(settings?.aiModel || '').trim();
  return {
    preset,
    endpoint: preset === 'minimax' ? MINIMAX_ENDPOINT : String(settings?.aiEndpoint || '').trim(),
    model: model || (preset === 'minimax' ? MINIMAX_DEFAULT_MODEL : ''),
    reasoningEffort: settings?.aiReasoningEffort ?? 'low',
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

/** 去掉思考内容：<think>…</think>（MiniMax M 系列不分开时放在 content 里），没闭合的 <think> 后面全部去掉。 */
export function stripThinking(text) {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '')
    .trim();
}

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
  check('去掉 <think>', stripThinking('<think>想一想 {"x":1}</think>\n{"a":1}') === '{"a":1}' && parseJsonLoose(stripThinking('<THINK>a</THINK>```json\n{"a":4}\n```'))?.a === 4);
  check('没闭合的 <think> 后面都去掉', stripThinking('{"a":5}<think>还没想完') === '{"a":5}');
  check('https 地址', endpointOrigin('https://api.example.com/v1/chat/completions').origin === 'https://api.example.com/*');
  check('http 只允许本机', Boolean(endpointOrigin('http://example.com/v1').error) && !endpointOrigin('http://localhost:11434/v1/chat/completions').error);
  check('无效网址', Boolean(endpointOrigin('abc').error));
  const u = currentUsage({ month: '2000-01', monthCount: 9, day: '2000-01-01', dayCount: 5 }, new Date(2026, 11, 6));
  check('换月清零', u.month === '2026-12' && u.monthCount === 0 && u.dayCount === 0);
  check('同一天保留', currentUsage({ month: '2026-12', monthCount: 3, monthInput: 1, monthOutput: 1, day: '2026-12-06', dayCount: 2 }, new Date(2026, 11, 6)).dayCount === 2);
  check('配置：没设置时用 MiniMax 预设和默认模型', aiConfig({}).preset === 'minimax' && aiConfig({}).endpoint === MINIMAX_ENDPOINT && aiConfig({}).model === MINIMAX_DEFAULT_MODEL && aiConfig({}).dailyLimit === 200 && missingConfig(aiConfig({})) === '');
  check('配置：以前填过别的地址算自定义，缺了要提示', aiConfig({ aiEndpoint: 'https://x/v1' }).preset === 'custom' && missingConfig(aiConfig({ aiPreset: 'custom' })) === '请先填写接口地址' && missingConfig(aiConfig({ aiEndpoint: 'https://x/v1', aiModel: '' })) === '请先填写模型名称' && missingConfig(aiConfig({ aiEndpoint: 'https://x/v1', aiModel: 'm' })) === '');
  check('配置：选了 MiniMax 就用固定地址', aiConfig({ aiPreset: 'minimax', aiEndpoint: 'https://x/v1', aiModel: 'MiniMax-M4' }).endpoint === MINIMAX_ENDPOINT);
  check('思考参数：MiniMax 默认 low，M3 能关，M4 关不掉改 low，别的模型不传', JSON.stringify(reasoningParams('MiniMax-M3.1-Flash', 'low')) === '{"reasoning_split":true,"reasoning_effort":"low"}' && JSON.stringify(reasoningParams('MiniMax-M3', 'off')) === '{"reasoning_split":true,"thinking":{"type":"disabled"}}' && reasoningParams('MiniMax-M4', 'off').reasoning_effort === 'low' && !('thinking' in reasoningParams('MiniMax-M4', 'off')) && JSON.stringify(reasoningParams('MiniMax-M4', '')) === '{"reasoning_split":true}' && JSON.stringify(reasoningParams('gpt-4o-mini', 'low')) === '{}' && !('reasoning_effort' in reasoningParams('MiniMax-M3', 'high')));
  check('Key 打码', maskKey('sk-1234567890abcd') === 'sk-1••••abcd');
  check('旧的 AI 建议和判断记录读取时去掉', !('log' in normalizeState({ usage: {}, suggestions: [1], log: [1] })) && !('suggestions' in normalizeState({ suggestions: [] })));
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}`);
  console.log(failed.length ? `失败 ${failed.length} 项` : `全部通过（${results.length} 项）`);
  return failed.length === 0;
}
