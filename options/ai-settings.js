// 设置页「AI 助手」：服务商预设（MiniMax 国际版 / 自定义 OpenAI 兼容接口）、模型、思考深度、API Key（只存本机）、每日上限、AI 工作模式（关闭 / 影子 / 草稿确认）、测试连接、用量。
// v0.16.0：第一次开启要同意「达人的消息会发给 AI 服务商」（aiDataConsentAt；以前只针对测试连接的同意不算）。
// 保存时向浏览器申请接口地址的访问权限（optional_host_permissions），必须在点击事件里同步发起，所以 saveAi() 一开始就申请。
import { aiModeOf, AI_MODE_LABEL } from '../shared/ai-reply.js';
import { KEYS, getSettings, saveSettings, onKeyChanged } from '../shared/storage.js';
import { aiConfig, endpointOrigin, getApiKey, saveApiKey, maskKey, getAiState, currentUsage, MINIMAX_ENDPOINT, MINIMAX_MODELS, MINIMAX_DEFAULT_MODEL, presetOf, isMiniMaxModel } from '../shared/ai.js';
import { withTimeout } from '../content/drivers/common.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('设置');
const $ = (id) => document.getElementById(id);
let saved = null; // 上次保存的设置
let savedKey = '';
let consentGiven = false; // 这次在弹窗里同意了

function updateEnabledLook() {
  $('aiFields').classList.toggle('off', !$('aiEnabled').checked);
}

function updatePlaceholders() {
  const mm = $('aiPreset').value === 'minimax';
  $('aiModel').placeholder = mm ? `留空用 ${MINIMAX_DEFAULT_MODEL}` : '例如 gpt-4o-mini、deepseek-chat、qwen-plus';
  $('aiApiKey').placeholder = savedKey ? `已保存 ${maskKey(savedKey)}，留空不修改` : mm ? 'MiniMax 的 API Key' : 'sk-…';
}

/** 按服务商显示：自定义才有接口地址；MiniMax 模型才有思考深度。 */
function updatePresetLook() {
  const mm = $('aiPreset').value === 'minimax';
  document.querySelectorAll('.ai-custom').forEach((el) => (el.hidden = mm));
  const model = $('aiModel').value.trim() || (mm ? MINIMAX_DEFAULT_MODEL : '');
  document.querySelectorAll('.ai-mm').forEach((el) => (el.hidden = !isMiniMaxModel(model)));
  $('aiModelList').replaceChildren(...(mm ? MINIMAX_MODELS : []).map((m) => Object.assign(document.createElement('option'), { value: m })));
  $('aiPresetHint').textContent = mm
    ? `接口 ${MINIMAX_ENDPOINT}（OpenAI 兼容）。模型可以从下拉里选或手填：MiniMax-M3.1-Flash（默认）、MiniMax-M4、MiniMax-M3（M2.x 已下线）。M4 / M3.1-Flash 的思考关不掉，思考深度选 low 延迟最低；只有 MiniMax-M3 能关闭思考。`
    : '填完整的 Chat Completions 地址（OpenAI、DeepSeek、通义千问、Kimi、本机模型等），模型名称必须填写。';
  updatePlaceholders();
}

export async function initAiSettings() {
  saved = await getSettings();
  savedKey = await getApiKey();
  // 以前开着、但没同意过新的数据说明：先显示成关闭，重新勾选时弹说明
  const needConsent = Boolean(saved.aiEnabled) && !saved.aiDataConsentAt;
  $('aiEnabled').checked = Boolean(saved.aiEnabled) && !needConsent;
  $('aiConsentNeeded').hidden = !needConsent;
  $('aiPreset').value = presetOf(saved);
  $('aiEndpoint').value = presetOf(saved) === 'custom' ? saved.aiEndpoint || '' : '';
  $('aiModel').value = saved.aiModel || '';
  $('aiReasoningEffort').value = saved.aiReasoningEffort ?? 'low';
  for (const r of document.querySelectorAll('input[name="aiMode"]')) r.checked = r.value === aiModeOf(saved);
  $('aiApiKey').value = '';
  $('aiDailyLimit').value = saved.aiDailyLimit;
  $('aiTimeoutSec').value = saved.aiTimeoutSec;
  $('aiChatLimit').value = saved.aiChatLimit ?? 40;
  $('aiDraftDuringTakeover').checked = saved.aiDraftDuringTakeover !== false;
  updatePresetLook();
  updateEnabledLook();
  await renderUsage();
}

function readForm() {
  const preset = $('aiPreset').value === 'custom' ? 'custom' : 'minimax';
  const typedEndpoint = $('aiEndpoint').value.trim();
  const endpoint = preset === 'minimax' ? MINIMAX_ENDPOINT : typedEndpoint;
  const model = $('aiModel').value.trim();
  const daily = Math.floor(Number($('aiDailyLimit').value));
  const timeout = Math.floor(Number($('aiTimeoutSec').value));
  const chatLimit = Math.floor(Number($('aiChatLimit').value));
  const enabled = $('aiEnabled').checked;
  // 没开 AI、也没填地址时不校验地址（什么都不保存也行）
  const origin = endpoint ? endpointOrigin(endpoint) : { origin: '', error: enabled ? '开启 AI 助手前请填写接口地址。' : '' };
  const error =
    origin.error ||
    (!(daily >= 1 && daily <= 5000) ? '每天最多调用次数要在 1~5000 之间。' : '') ||
    (!(timeout >= 5 && timeout <= 120) ? '请求超时要在 5~120 秒之间。' : '') ||
    (!(chatLimit >= 20 && chatLimit <= 100) ? '发给 AI 的聊天条数要在 20~100 之间。' : '') ||
    (enabled && preset === 'custom' && !model ? '开启 AI 助手前请填写模型名称。' : '') ||
    (enabled && !savedKey && !$('aiApiKey').value.trim() ? '开启 AI 助手前请填写 API Key。' : '');
  return {
    error,
    origin: origin.origin,
    values: {
      aiEnabled: enabled,
      aiPreset: preset,
      aiEndpoint: preset === 'custom' ? typedEndpoint : saved?.aiEndpoint || '', // 选 MiniMax 时保留以前填的自定义地址，切回来还在
      aiModel: model,
      aiReasoningEffort: $('aiReasoningEffort').value,
      aiMode: document.querySelector('input[name="aiMode"]:checked')?.value || 'off',
      aiDailyLimit: daily,
      aiTimeoutSec: timeout,
      aiChatLimit: chatLimit,
      aiDraftDuringTakeover: $('aiDraftDuringTakeover').checked,
    },
  };
}

function showResult(text, ok) {
  const el = $('aiResult');
  el.hidden = false;
  el.textContent = text;
  el.className = `result ${ok ? 'ok' : 'bad'}`;
}

/**
 * 保存 AI 设置。必须在点击事件里直接调用：第一个 await 之前就向浏览器申请接口地址的权限。
 * 返回 { error } 或 {}。
 */
export function saveAi() {
  const form = readForm();
  if (form.error) return Promise.resolve({ error: form.error });
  const typedKey = $('aiApiKey').value.trim();
  const needPermission = form.origin && (form.values.aiEnabled || savedKey || typedKey);
  const permission = needPermission && chrome.permissions?.request ? chrome.permissions.request({ origins: [form.origin] }).catch(() => false) : Promise.resolve(true);
  return (async () => {
    const granted = await permission;
    const prevEndpoint = saved ? aiConfig(saved).endpoint : '';
    const prevOrigin = prevEndpoint ? endpointOrigin(prevEndpoint).origin : '';
    const values = { ...form.values };
    if (values.aiEnabled && !saved?.aiConsentAt) values.aiConsentAt = Date.now();
    if (values.aiEnabled && !saved?.aiDataConsentAt) values.aiDataConsentAt = Date.now(); // 能勾上就是在弹窗里同意过了
    saved = await saveSettings(values);
    if (typedKey) {
      await saveApiKey(typedKey);
      savedKey = typedKey;
      $('aiApiKey').value = '';
    }
    // 换了接口地址：收回旧地址的访问权限
    if (prevOrigin && prevOrigin !== form.origin && chrome.permissions?.remove) await chrome.permissions.remove({ origins: [prevOrigin] }).catch(() => {});
    $('aiConsentNeeded').hidden = !(saved.aiEnabled && !saved.aiDataConsentAt);
    updatePlaceholders();
    log.step('保存 AI 设置', { result: `${values.aiEnabled ? '开启' : '关闭'}，${values.aiPreset === 'minimax' ? 'MiniMax' : '自定义接口'} ${aiConfig(saved).model || '未填模型'}，思考 ${values.aiReasoningEffort || '不传'}，工作模式 ${AI_MODE_LABEL[values.aiMode] || values.aiMode}${typedKey ? '，更新了 API Key' : ''}` });
    if (!granted && form.origin) return { error: `没有允许访问 ${form.origin.replace('/*', '')}：AI 请求会失败。再点一次保存，在弹窗里选「允许」。` };
    return {};
  })();
}

$('aiEnabled').addEventListener('change', () => {
  const box = $('aiEnabled');
  if (box.checked && !saved?.aiDataConsentAt && !consentGiven) {
    box.checked = false;
    $('aiConsentDialog').showModal();
    return;
  }
  updateEnabledLook();
});
$('btnAiConsentOk').addEventListener('click', () => {
  consentGiven = true;
  $('aiEnabled').checked = true;
  $('aiConsentDialog').close();
  updateEnabledLook();
  showResult('已开启，点「保存 AI 设置」后生效。', true);
});
$('btnAiConsentCancel').addEventListener('click', () => $('aiConsentDialog').close());
$('aiPreset').addEventListener('change', () => {
  if ($('aiPreset').value === 'custom' && !$('aiEndpoint').value) $('aiEndpoint').value = saved?.aiEndpoint || '';
  updatePresetLook();
});
$('aiModel').addEventListener('input', updatePresetLook);
$('btnShowAiKey').addEventListener('click', () => {
  const el = $('aiApiKey');
  el.type = el.type === 'password' ? 'text' : 'password';
  $('btnShowAiKey').textContent = el.type === 'password' ? '显示' : '隐藏';
});
$('btnClearAiKey').addEventListener('click', async () => {
  if (!confirm('清除保存的 API Key？清除后 AI 功能不能使用，直到重新填写。')) return;
  await saveApiKey('');
  savedKey = '';
  $('aiApiKey').value = '';
  if (saved?.aiEnabled) saved = await saveSettings({ aiEnabled: false });
  $('aiEnabled').checked = false;
  updateEnabledLook();
  updatePlaceholders();
  log.step('清除 AI API Key');
  showResult('已清除 API Key，AI 助手已关闭。', true);
});
$('btnAiSave').addEventListener('click', async () => {
  const res = await saveAi();
  if (res.error) return showResult(res.error, false);
  $('aiResult').hidden = true;
  $('aiSaved').hidden = false;
  setTimeout(() => ($('aiSaved').hidden = true), 1500);
});
$('btnAiTest').addEventListener('click', async () => {
  const btn = $('btnAiTest');
  btn.disabled = true;
  showResult('正在保存设置并测试连接……', true);
  try {
    const res = await saveAi();
    if (res.error) throw new Error(res.error);
    const out = await withTimeout(chrome.runtime.sendMessage({ type: 'ai:test' }), 90_000, '后台没有响应');
    if (!out?.ok) throw new Error(out?.error || '后台没有响应');
    showResult(`连接成功：模型 ${out.model}，用时 ${(out.ms / 1000).toFixed(1)} 秒，输入 ${out.usage.input} / 输出 ${out.usage.output} tokens。`, true);
  } catch (err) {
    showResult(`连接失败：${err.message}`, false);
  } finally {
    btn.disabled = false;
  }
});

async function renderUsage() {
  const settings = saved || (await getSettings());
  const st = await getAiState();
  const u = currentUsage(st.usage);
  const per = u.monthCount ? Math.round((u.monthInput + u.monthOutput) / u.monthCount) : 0;
  $('aiUsage').textContent = `本月调用 ${u.monthCount} 次（输入 ${u.monthInput.toLocaleString()} / 输出 ${u.monthOutput.toLocaleString()} tokens${per ? `，平均每次约 ${per.toLocaleString()}` : ''}）；今天 ${u.dayCount} / ${settings.aiDailyLimit} 次。`;
}

onKeyChanged(KEYS.AI_STATE, () => renderUsage().catch((err) => log.error(err)));
