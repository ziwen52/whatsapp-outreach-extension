// AI 请求（只在后台发出）：任意 OpenAI 兼容接口（Chat Completions），下一步接入 MiniMax。
//
// - API Key 从 ai_api_key 键读取，只放进请求头，绝不写日志、不放进错误信息。
// - 接口地址的访问权限是 optional_host_permissions，在设置页保存时由用户授权；没授权就不发请求。
// - 每次请求先占用一次「今日调用次数」（超过 aiDailyLimit 不发），用掉的 token 记进本月统计。
// - 每次请求都有超时（AbortController），超时或失败抛 AiError。
// v0.14.0 删除了 Anthropic 专用调用、AI 意图识别、AI 草稿、用 AI 整理文档；现在只有「测试连接」会调用，v0.15 的 AI 回复复用 callAi。
import { aiConfig, missingConfig, getApiKey, reserveCall, addTokens, parseJsonLoose, endpointOrigin } from '../shared/ai.js';
import { getSettings } from '../shared/storage.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI');

export class AiError extends Error {
  constructor(message, code = 'error') {
    super(message);
    this.name = 'AiError';
    this.code = code;
  }
}

// 只有新的 Claude 模型支持这些参数，用户自己填了旧模型时不带，避免 400
const supportsStructured = (model) => /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|(?:opus|sonnet|haiku)-4-[5-9])/.test(model);
const supportsEffort = (model) => /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[5-9]|opus-4-[5-9]|sonnet-4-6)/.test(model);
// 服务端拒答兜底（官方接口、Opus / Sonnet / Fable 5 系列；Haiku 没有服务端兜底）
const supportsFallback = (model, endpoint) => /^claude-(?:opus|sonnet|fable|mythos)-[5-9]/.test(model) && /^https:\/\/api\.anthropic\.com\//.test(endpoint);

/** 错误信息：HTTP 状态 → 中文说明。只用接口返回的错误说明，不带请求头。 */
async function httpError(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = String(body?.error?.message || body?.message || body?.error || '').slice(0, 200);
  } catch {
    /* 不是 JSON，忽略 */
  }
  const s = res.status;
  const base =
    s === 401 ? 'API Key 无效或已过期'
    : s === 403 ? '没有权限使用这个模型或接口'
    : s === 404 ? '接口地址或模型名称不对'
    : s === 429 ? '请求太频繁或账户额度不足'
    : s === 400 ? '请求参数不被接受（检查模型名称）'
    : s >= 500 ? '服务商暂时不可用，请稍后再试'
    : `接口返回 ${s}`;
  return new AiError(`${base}${detail ? `：${detail}` : ''}`, `http_${s}`);
}

async function callOpenAi(cfg, key, req, signal) {
  const send = (limitField) =>
    fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.input },
        ],
        [limitField]: req.maxTokens,
      }),
      signal,
    });
  let res = await send('max_tokens');
  if (res.status === 400) {
    // 有的模型（例如 OpenAI 的推理模型）只认 max_completion_tokens
    const copy = res.clone();
    const msg = await copy.text().catch(() => '');
    if (/max_completion_tokens/.test(msg)) res = await send('max_completion_tokens');
    else res = new Response(msg, { status: 400, headers: res.headers });
  }
  if (!res.ok) throw await httpError(res);
  const data = await res.json();
  const choice = data?.choices?.[0];
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  if (choice?.finish_reason === 'length') throw new AiError('AI 的输出太长被截断了', 'max_tokens');
  if (choice?.finish_reason === 'content_filter') throw new AiError('AI 拒绝处理这段内容', 'refusal');
  return { text, stopReason: choice?.finish_reason || '', usage: { input: data?.usage?.prompt_tokens || 0, output: data?.usage?.completion_tokens || 0 } };
}

/**
 * 发一次请求。req：{ system, input, json（是否解析 JSON）, maxTokens, timeoutMs, purpose }。
 * 返回 { text, json, usage, ms }；失败抛 AiError（不会带 API Key）。
 */
export async function callAi(req, settingsArg) {
  const settings = settingsArg || (await getSettings());
  const cfg = aiConfig(settings);
  if (!cfg.enabled && !req.ignoreEnabled) throw new AiError('AI 助手没有开启', 'disabled');
  const missing = missingConfig(cfg);
  if (missing) throw new AiError(missing, 'config');
  const o = endpointOrigin(cfg.endpoint);
  if (o.error) throw new AiError(o.error, 'config');
  if (globalThis.chrome?.permissions?.contains && !(await chrome.permissions.contains({ origins: [o.origin] }))) {
    throw new AiError('没有访问这个接口地址的权限：请在设置页「AI 助手」里重新保存设置并允许访问', 'permission');
  }
  const key = await getApiKey();
  if (!key) throw new AiError('没有填写 API Key', 'config');
  if (!(await reserveCall(cfg.dailyLimit))) throw new AiError(`今天的 AI 调用次数已达到上限 ${cfg.dailyLimit} 次`, 'limit');

  const controller = new AbortController();
  const timeoutMs = req.timeoutMs || cfg.timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const out = await callOpenAi(cfg, key, req, controller.signal);
    await addTokens(out.usage.input, out.usage.output);
    const ms = Date.now() - started;
    log.step('AI 请求完成', { result: `${req.purpose || ''} ${cfg.model}，${Math.round(ms / 100) / 10} 秒，输入 ${out.usage.input} / 输出 ${out.usage.output} tokens` });
    return { ...out, json: req.json ? parseJsonLoose(out.text) : null, ms, model: cfg.model };
  } catch (err) {
    if (err?.name === 'AbortError') throw new AiError(`AI ${Math.round(timeoutMs / 1000)} 秒没有响应（超时）`, 'timeout');
    if (err instanceof AiError) throw err;
    throw new AiError(`连接 AI 接口失败：${String(err?.message || err).slice(0, 120)}`, 'network');
  } finally {
    clearTimeout(timer);
  }
}

/** 设置页「测试连接」：用当前保存的设置发一个很小的请求（不要求总开关已开启）。 */
export async function testConnection() {
  const out = await callAi({
    purpose: '测试连接',
    system: '你是连接测试。只输出 JSON：{"ok": true}',
    input: '测试',
    json: true,
    maxTokens: 2000,
    timeoutMs: 60_000,
    ignoreEnabled: true,
  });
  if (!out.json || out.json.ok !== true) throw new AiError(`接口能连上，但返回的内容不是预期的 JSON：${out.text.slice(0, 80)}`, 'format');
  return { model: out.model, ms: out.ms, usage: out.usage };
}
