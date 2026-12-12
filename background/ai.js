// AI 请求（只在后台发出）：OpenAI 兼容接口（Chat Completions），v0.16.0 起预设 MiniMax 国际版。
//
// - API Key 从 ai_api_key 键读取，只放进请求头，绝不写日志、不放进错误信息。
// - 接口地址的访问权限是 optional_host_permissions，在设置页保存时由用户授权；没授权就不发请求。
// - 每次请求先占用一次「今日调用次数」（超过 aiDailyLimit 不发），用掉的 token 记进本月统计。
// - 每次请求都有超时（AbortController），超时或失败抛 AiError。
// v0.16.0：AI 判断和回复（background/ai-reply.js，只在测试和影子模式里）也用 callAi，失败或超时重试 1 次。
import { aiConfig, missingConfig, getApiKey, reserveCall, addTokens, parseJsonLoose, endpointOrigin, reasoningParams, isMiniMaxModel, stripThinking } from '../shared/ai.js';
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
  const extra = reasoningParams(cfg.model, cfg.reasoningEffort);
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
        ...extra,
      }),
      signal,
    });
  // MiniMax 推荐 max_completion_tokens（思考也算在里面）
  let res = await send(isMiniMaxModel(cfg.model) ? 'max_completion_tokens' : 'max_tokens');
  if (res.status === 400 && !isMiniMaxModel(cfg.model)) {
    // 有的模型（例如 OpenAI 的推理模型）只认 max_completion_tokens
    const copy = res.clone();
    const msg = await copy.text().catch(() => '');
    if (/max_completion_tokens/.test(msg)) res = await send('max_completion_tokens');
    else res = new Response(msg, { status: 400, headers: res.headers });
  }
  if (!res.ok) throw await httpError(res);
  const data = await res.json();
  const choice = data?.choices?.[0];
  const raw = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  const text = stripThinking(raw);
  const reasoning = typeof choice?.message?.reasoning_content === 'string' ? choice.message.reasoning_content : '';
  if (choice?.finish_reason === 'length') throw new AiError(text ? 'AI 的输出太长被截断了' : 'AI 思考太久，输出被截断了（可以把思考深度调低）', 'max_tokens');
  if (choice?.finish_reason === 'content_filter' || data?.output_sensitive === true) throw new AiError('AI 拒绝处理这段内容', 'refusal');
  return { text, raw, reasoning, stopReason: choice?.finish_reason || '', usage: { input: data?.usage?.prompt_tokens || 0, output: data?.usage?.completion_tokens || 0 } };
}

/** 这些错误重试也没用（配置、权限、上限、关闭），直接失败。 */
const NO_RETRY = new Set(['disabled', 'config', 'permission', 'limit', 'refusal', 'http_400', 'http_401', 'http_403', 'http_404']);

/**
 * 发一次请求。req：{ system, input, json（是否解析 JSON）, maxTokens, timeoutMs, purpose, retries（失败或超时再试几次，默认 0）, ignoreEnabled }。
 * 返回 { text, raw, reasoning, json, usage, ms, model, attempts }；失败抛 AiError（不会带 API Key）。每次尝试都占一次每日上限、记 token。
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
  const timeoutMs = req.timeoutMs || cfg.timeoutMs;
  const started = Date.now();
  const tries = 1 + Math.max(0, Math.min(2, Number(req.retries) || 0));
  let lastErr = null;
  const usage = { input: 0, output: 0 };
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (!(await reserveCall(cfg.dailyLimit))) throw new AiError(`今天的 AI 调用次数已达到上限 ${cfg.dailyLimit} 次`, 'limit');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const out = await callOpenAi(cfg, key, req, controller.signal);
      await addTokens(out.usage.input, out.usage.output);
      usage.input += out.usage.input;
      usage.output += out.usage.output;
      const ms = Date.now() - started;
      log.step('AI 请求完成', { result: `${req.purpose || ''} ${cfg.model}，${Math.round(ms / 100) / 10} 秒，输入 ${out.usage.input} / 输出 ${out.usage.output} tokens${attempt > 1 ? `（第 ${attempt} 次）` : ''}` });
      return { ...out, usage, json: req.json ? parseJsonLoose(out.text) : null, ms, model: cfg.model, attempts: attempt };
    } catch (err) {
      lastErr =
        err?.name === 'AbortError' ? new AiError(`AI ${Math.round(timeoutMs / 1000)} 秒没有响应（超时）`, 'timeout')
        : err instanceof AiError ? err
        : new AiError(`连接 AI 接口失败：${String(err?.message || err).slice(0, 120)}`, 'network');
      if (NO_RETRY.has(lastErr.code) || attempt === tries) break;
      log.warn('AI 请求失败，重试一次', { result: `${req.purpose || ''} ${lastErr.message}` });
    } finally {
      clearTimeout(timer);
    }
  }
  lastErr.usage = usage;
  lastErr.ms = Date.now() - started;
  throw lastErr;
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
