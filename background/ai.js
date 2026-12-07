// AI 请求（只在后台发出）：Anthropic Claude（Messages API，流式读取）或任意 OpenAI 兼容接口（Chat Completions）。
//
// - API Key 从 ai_api_key 键读取，只放进请求头，绝不写日志、不放进错误信息。
// - 接口地址的访问权限是 optional_host_permissions，在设置页保存时由用户授权；没授权就不发请求。
// - 每次请求先占用一次「今日调用次数」（超过 aiDailyLimit 不发），用掉的 token 记进本月统计。
// - 每次请求都有超时（AbortController），超时或失败抛 AiError，由调用方按「没匹配」处理。
//
// 没有用 Anthropic 官方 SDK：插件不用打包工具（CLAUDE.md 技术约束 1），SDK 依赖其他 npm 包、不能直接在
// service worker 里按原样加载；OpenAI 兼容接口本来也只能直接发 HTTP 请求。所以两种服务商都用 fetch。
import {
  PROVIDER,
  aiConfig,
  getApiKey,
  reserveCall,
  addTokens,
  parseJsonLoose,
  endpointOrigin,
  INTENT_SYSTEM,
  intentSchema,
  buildIntentInput,
  validateIntent,
  DRAFT_SYSTEM,
  DRAFT_SCHEMA,
  buildDraftInput,
  DOC_SYSTEM,
  docSchema,
  buildDocInput,
} from '../shared/ai.js';
import { getSettings } from '../shared/storage.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI');
const ANTHROPIC_VERSION = '2023-06-01';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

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

/** 读取 Anthropic 的流式响应（SSE），拼出文字、停止原因和用量。 */
async function readAnthropicStream(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let stopReason = '';
  const usage = { input: 0, output: 0 };
  const handle = (data) => {
    let ev;
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev.type === 'message_start') {
      const u = ev.message?.usage || {};
      usage.input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      usage.output = u.output_tokens || 0;
    } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      text += ev.delta.text;
    } else if (ev.type === 'message_delta') {
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage?.output_tokens) usage.output = ev.usage.output_tokens;
      if (ev.usage?.input_tokens) usage.input = ev.usage.input_tokens + (ev.usage.cache_read_input_tokens || 0) + (ev.usage.cache_creation_input_tokens || 0);
    } else if (ev.type === 'error') {
      throw new AiError(`服务商返回错误：${String(ev.error?.message || ev.error?.type || '未知').slice(0, 200)}`, 'stream_error');
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (data) handle(data);
    }
  }
  return { text, stopReason, usage };
}

async function callAnthropic(cfg, key, req, signal) {
  const body = {
    model: cfg.model,
    max_tokens: req.maxTokens,
    stream: true,
    system: req.system,
    messages: [{ role: 'user', content: req.input }],
  };
  const outputConfig = {};
  if (req.schema && supportsStructured(cfg.model)) outputConfig.format = { type: 'json_schema', schema: req.schema };
  if (req.effort && supportsEffort(cfg.model)) outputConfig.effort = req.effort;
  if (Object.keys(outputConfig).length) body.output_config = outputConfig;
  const headers = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': ANTHROPIC_VERSION,
    // 扩展发出的请求带 Origin 头，官方接口要求带上这个头才接受（Key 只存在本机，不会给网页）
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (supportsFallback(cfg.model, cfg.endpoint)) {
    headers['anthropic-beta'] = FALLBACK_BETA;
    body.fallbacks = 'default';
  }
  const res = await fetch(cfg.endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) throw await httpError(res);
  const out = await readAnthropicStream(res);
  if (out.stopReason === 'refusal') throw new AiError('AI 拒绝处理这段内容', 'refusal');
  if (out.stopReason === 'max_tokens') throw new AiError('AI 的输出太长被截断了（文档太长时请分成几份导入）', 'max_tokens');
  return out;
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
  if (choice?.finish_reason === 'length') throw new AiError('AI 的输出太长被截断了（文档太长时请分成几份导入）', 'max_tokens');
  if (choice?.finish_reason === 'content_filter') throw new AiError('AI 拒绝处理这段内容', 'refusal');
  return { text, stopReason: choice?.finish_reason || '', usage: { input: data?.usage?.prompt_tokens || 0, output: data?.usage?.completion_tokens || 0 } };
}

/**
 * 发一次请求。req：{ system, input, schema, maxTokens, effort, timeoutMs, purpose }。
 * 返回 { text, json, usage, ms }；失败抛 AiError（不会带 API Key）。
 */
export async function callAi(req, settingsArg) {
  const settings = settingsArg || (await getSettings());
  const cfg = aiConfig(settings);
  if (!cfg.enabled && !req.ignoreEnabled) throw new AiError('AI 助手没有开启', 'disabled');
  if (!cfg.model) throw new AiError('没有填写模型名称', 'config');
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
    const call = cfg.provider === PROVIDER.OPENAI ? callOpenAi : callAnthropic;
    const out = await call(cfg, key, req, controller.signal);
    await addTokens(out.usage.input, out.usage.output);
    const ms = Date.now() - started;
    log.step('AI 请求完成', { result: `${req.purpose || ''} ${cfg.model}，${Math.round(ms / 100) / 10} 秒，输入 ${out.usage.input} / 输出 ${out.usage.output} tokens` });
    return { ...out, json: req.schema || req.json ? parseJsonLoose(out.text) : null, ms, model: cfg.model };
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
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
    maxTokens: 2000,
    effort: 'low',
    timeoutMs: 60_000,
    ignoreEnabled: true,
  });
  if (!out.json || out.json.ok !== true) throw new AiError(`接口能连上，但返回的内容不是预期的 JSON：${out.text.slice(0, 80)}`, 'format');
  return { model: out.model, ms: out.ms, usage: out.usage };
}

/**
 * 识别达人意图。scripts：[{ id, name, intent, keywords }]（当前阶段可用的自动回复话术）。
 * 返回 validateIntent 的结果 + usage；失败抛 AiError。
 */
export async function recognizeIntent({ messages, stage, stages, scripts }, settings) {
  const scriptIds = scripts.map((s) => s.id);
  const out = await callAi(
    {
      purpose: '意图识别',
      system: INTENT_SYSTEM,
      input: buildIntentInput({ messages, stage, stages, scripts }),
      schema: intentSchema(scriptIds, stages),
      maxTokens: 4000,
      effort: 'low',
    },
    settings,
  );
  const v = validateIntent(out.json ?? out.text, { scriptIds, stages, currentStage: stage });
  if (v.error) throw new AiError(v.error, 'format');
  return { ...v, usage: out.usage };
}

/** AI 草稿：按话术库的语气起草一条回复（只显示在侧边栏，绝不自动发送）。 */
export async function draftReply({ messages, stage, samples }, settings) {
  const out = await callAi(
    {
      purpose: 'AI 草稿',
      system: DRAFT_SYSTEM,
      input: buildDraftInput({ messages, stage, samples }),
      schema: DRAFT_SCHEMA,
      maxTokens: 4000,
      effort: 'low',
    },
    settings,
  );
  const draft = String(out.json?.draft ?? '').trim();
  if (!draft) throw new AiError('AI 没有给出草稿', 'format');
  return draft.slice(0, 1000);
}

/**
 * 整理话术文档（一段）：返回 AI 给出的话术数组（正文要求原样摘录，页面上再核对）。
 * stages / brands：当前设置里的合作阶段、品牌名（AI 只能从里面选）。
 */
export async function organizeDocument({ text, stages, brands, customs = [] }) {
  const out = await callAi({
    purpose: '整理话术文档',
    system: DOC_SYSTEM,
    input: buildDocInput({ text, stages, brands, customs }),
    schema: docSchema(stages, customs),
    maxTokens: 32000,
    timeoutMs: 5 * 60_000,
  });
  const json = out.json;
  const list = Array.isArray(json) ? json : Array.isArray(json?.scripts) ? json.scripts : null;
  if (!list) throw new AiError('AI 返回的格式不对（不是话术列表）', 'format');
  return { items: list, usage: out.usage };
}
