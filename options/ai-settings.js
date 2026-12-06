// 设置页「AI 助手」：服务商、接口地址、模型、API Key（只存本机）、每日上限、意图识别和草稿开关、测试连接、用量、AI 判断记录。
// 保存时向浏览器申请接口地址的访问权限（optional_host_permissions），必须在点击事件里同步发起，所以 saveAi() 一开始就申请。
import { KEYS, getSettings, saveSettings, onKeyChanged } from '../shared/storage.js';
import { PROVIDER, DEFAULT_ENDPOINT, DEFAULT_MODEL, aiConfig, endpointOrigin, getApiKey, saveApiKey, maskKey, getAiState, patchAiState, currentUsage } from '../shared/ai.js';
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
  const p = $('aiProvider').value;
  $('aiEndpoint').placeholder = DEFAULT_ENDPOINT[p];
  $('aiModel').placeholder = p === PROVIDER.ANTHROPIC ? DEFAULT_MODEL.anthropic : '例如 gpt-4o-mini、deepseek-chat、qwen-plus';
  $('aiApiKey').placeholder = savedKey ? `已保存 ${maskKey(savedKey)}，留空不修改` : p === PROVIDER.ANTHROPIC ? 'sk-ant-…' : 'sk-…';
}

export async function initAiSettings() {
  saved = await getSettings();
  savedKey = await getApiKey();
  $('aiEnabled').checked = Boolean(saved.aiEnabled);
  $('aiProvider').value = saved.aiProvider === PROVIDER.OPENAI ? PROVIDER.OPENAI : PROVIDER.ANTHROPIC;
  $('aiEndpoint').value = saved.aiEndpoint || '';
  $('aiModel').value = saved.aiModel || '';
  $('aiApiKey').value = '';
  $('aiDailyLimit').value = saved.aiDailyLimit;
  $('aiTimeoutSec').value = saved.aiTimeoutSec;
  $('aiIntentEnabled').checked = saved.aiIntentEnabled !== false;
  $('aiConfidence').value = saved.aiConfidence;
  $('aiDraftEnabled').checked = Boolean(saved.aiDraftEnabled);
  updatePlaceholders();
  updateEnabledLook();
  await renderUsage();
}

function readForm() {
  const provider = $('aiProvider').value === PROVIDER.OPENAI ? PROVIDER.OPENAI : PROVIDER.ANTHROPIC;
  const endpoint = $('aiEndpoint').value.trim();
  const model = $('aiModel').value.trim();
  const daily = Math.floor(Number($('aiDailyLimit').value));
  const timeout = Math.floor(Number($('aiTimeoutSec').value));
  const conf = Number($('aiConfidence').value);
  const enabled = $('aiEnabled').checked;
  const origin = endpointOrigin(endpoint || DEFAULT_ENDPOINT[provider]);
  const error =
    origin.error ||
    (!(daily >= 1 && daily <= 5000) ? '每天最多调用次数要在 1~5000 之间。' : '') ||
    (!(timeout >= 5 && timeout <= 120) ? '识别超时要在 5~120 秒之间。' : '') ||
    (!(conf >= 0.5 && conf <= 1) ? '置信度门槛要在 0.5~1 之间。' : '') ||
    (enabled && !model && provider === PROVIDER.OPENAI ? '使用 OpenAI 兼容接口时请填写模型名称。' : '') ||
    (enabled && !savedKey && !$('aiApiKey').value.trim() ? '开启 AI 助手前请填写 API Key。' : '');
  return {
    error,
    origin: origin.origin,
    values: {
      aiEnabled: enabled,
      aiProvider: provider,
      aiEndpoint: endpoint,
      aiModel: model || DEFAULT_MODEL[provider],
      aiDailyLimit: daily,
      aiTimeoutSec: timeout,
      aiConfidence: Math.round(conf * 100) / 100,
      aiIntentEnabled: $('aiIntentEnabled').checked,
      aiDraftEnabled: $('aiDraftEnabled').checked,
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
  const needPermission = form.values.aiEnabled || savedKey || typedKey;
  const permission = needPermission && chrome.permissions?.request ? chrome.permissions.request({ origins: [form.origin] }).catch(() => false) : Promise.resolve(true);
  return (async () => {
    const granted = await permission;
    const prevOrigin = saved ? endpointOrigin(aiConfig(saved).endpoint).origin : '';
    const values = { ...form.values };
    if (values.aiEnabled && !saved?.aiConsentAt) values.aiConsentAt = Date.now();
    saved = await saveSettings(values);
    if (typedKey) {
      await saveApiKey(typedKey);
      savedKey = typedKey;
      $('aiApiKey').value = '';
    }
    // 换了接口地址：收回旧地址的访问权限
    if (prevOrigin && prevOrigin !== form.origin && chrome.permissions?.remove) await chrome.permissions.remove({ origins: [prevOrigin] }).catch(() => {});
    updatePlaceholders();
    log.step('保存 AI 设置', { result: `${values.aiEnabled ? '开启' : '关闭'}，${values.aiProvider}，${values.aiModel}${typedKey ? '，更新了 API Key' : ''}` });
    if (!granted) return { error: `没有允许访问 ${form.origin.replace('/*', '')}：AI 请求会失败。再点一次保存，在弹窗里选「允许」。` };
    return {};
  })();
}

$('aiEnabled').addEventListener('change', () => {
  const box = $('aiEnabled');
  if (box.checked && !saved?.aiConsentAt && !consentGiven) {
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
$('aiProvider').addEventListener('change', () => {
  // 换服务商时，模型名还是另一家的默认值就清掉
  const m = $('aiModel').value.trim();
  if (!m || Object.values(DEFAULT_MODEL).includes(m)) $('aiModel').value = DEFAULT_MODEL[$('aiProvider').value] || '';
  updatePlaceholders();
});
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
$('btnAiLogClear').addEventListener('click', async () => {
  if (!confirm('清空 AI 判断记录？')) return;
  await patchAiState(() => ({ log: [] }));
});

const pad = (n) => String(n).padStart(2, '0');
const fmt = (t) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

async function renderUsage() {
  const settings = saved || (await getSettings());
  const st = await getAiState();
  const u = currentUsage(st.usage);
  const per = u.monthCount ? Math.round((u.monthInput + u.monthOutput) / u.monthCount) : 0;
  $('aiUsage').textContent = `本月调用 ${u.monthCount} 次（输入 ${u.monthInput.toLocaleString()} / 输出 ${u.monthOutput.toLocaleString()} tokens${per ? `，平均每次约 ${per.toLocaleString()}` : ''}）；今天 ${u.dayCount} / ${settings.aiDailyLimit} 次。`;
  const body = $('aiLogBody');
  body.replaceChildren();
  for (const e of st.log.slice(0, 50)) {
    const tr = document.createElement('tr');
    const cells = [fmt(e.at), `${e.name || ''} …${e.phone || ''}`, e.summary || '', e.scriptId ? `${e.scriptId}「${e.scriptName || ''}」` : e.scriptName || '—', e.confidence == null ? '—' : Number(e.confidence).toFixed(2), `${e.result || ''}${e.reason ? `（${e.reason}）` : ''}${e.suggestedStage ? `；建议阶段：${e.suggestedStage}` : ''}`];
    for (const c of cells) tr.append(Object.assign(document.createElement('td'), { textContent: c }));
    body.append(tr);
  }
  if (!st.log.length) {
    const tr = document.createElement('tr');
    tr.append(Object.assign(document.createElement('td'), { colSpan: 6, textContent: '还没有记录', className: 'hint' }));
    body.append(tr);
  }
}

onKeyChanged(KEYS.AI_STATE, () => renderUsage().catch((err) => log.error(err)));
