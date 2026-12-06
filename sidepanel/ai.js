// 侧边栏「AI 建议」：自动回复关键词没命中、AI 又没把握时的建议（话术 / 合作阶段 / AI 草稿），由我一键确认。
// 确认发送、确认阶段、忽略都交给后台（ai:accept / ai:acceptStage / ai:dismiss）；这里不发 AI 请求。
import { KEYS, onKeyChanged } from '../shared/storage.js';
import { getAiState } from '../shared/ai.js';
import { withTimeout } from '../content/drivers/common.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const hm = (t) => {
  const d = new Date(t);
  const today = d.toDateString() === new Date().toDateString();
  return `${today ? '' : `${d.getMonth() + 1}/${d.getDate()} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

async function call(type, data) {
  const res = await withTimeout(chrome.runtime.sendMessage({ type, ...data }), 60_000, '后台没有响应');
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

function button(text, cls, onClick) {
  const b = Object.assign(document.createElement('button'), { type: 'button', className: `small-btn ${cls}`, textContent: text });
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } catch (err) {
      log.error(`${text}失败`, err);
      alert(`${text}失败：${err.message}`);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

function div(cls, text) {
  return Object.assign(document.createElement('div'), { className: cls, textContent: text });
}

// 正在编辑的草稿（重新渲染时保留）
const drafts = new Map();

async function render() {
  const { suggestions } = await getAiState();
  $('aiCard').hidden = !suggestions.length;
  const list = $('aiList');
  // 正在改草稿时不重画，免得输入被打断
  if (list.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return;
  list.replaceChildren();
  for (const s of suggestions) {
    const box = div('ai-sug', '');
    const head = div('head', '');
    head.append(Object.assign(document.createElement('strong'), { textContent: s.name || `…${String(s.phone).slice(-4)}` }));
    if (s.stage) head.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: s.stage }));
    head.append(Object.assign(document.createElement('span'), { className: 'muted', textContent: hm(s.at) }));
    box.append(head, div('msg', `达人：${s.summary || ''}`));
    if (s.scriptId) {
      box.append(div('', `AI 建议话术 ${s.scriptId}「${s.scriptName}」，置信度 ${Number(s.confidence ?? 0).toFixed(2)}${s.reason ? `（${s.reason}）` : ''}`));
      box.append(div('script', `${s.text}${s.images?.length ? `\n（另有 ${s.images.length} 张图片）` : ''}`));
    } else if (s.confidence != null && !s.sent && !s.suggestedStage) {
      box.append(div('muted', `AI 没找到合适的话术${s.reason ? `：${s.reason}` : ''}`));
    }
    if (s.sent) box.append(div('muted', '已确认发送'));
    const actions = div('row-actions', '');
    if (s.scriptId) actions.append(button('发送这条话术', 'primary', () => call('ai:accept', { id: s.id, use: 'script' })));
    if (s.suggestedStage) {
      box.append(div('', `AI 建议把合作阶段改为「${s.suggestedStage}」${!s.scriptId && s.reason ? `（${s.reason}）` : ''}`));
      actions.append(button(`改为「${s.suggestedStage}」`, '', () => call('ai:acceptStage', { id: s.id })));
    }
    if (s.draft) {
      box.append(div('', 'AI 草稿（可以先修改，确认后才发送）：'));
      const ta = document.createElement('textarea');
      ta.value = drafts.get(s.id) ?? s.draft;
      ta.addEventListener('input', () => drafts.set(s.id, ta.value));
      box.append(ta);
      actions.append(
        button('发送草稿', '', async () => {
          if (!ta.value.trim()) throw new Error('草稿是空的');
          if (!confirm(`发送这条草稿给 ${s.name || '这位达人'}？\n\n${ta.value.trim()}`)) return;
          await call('ai:accept', { id: s.id, use: 'draft', text: ta.value });
          drafts.delete(s.id);
        }),
      );
    }
    actions.append(
      button('忽略', '', async () => {
        await call('ai:dismiss', { id: s.id });
        drafts.delete(s.id);
      }),
    );
    box.append(actions);
    list.append(box);
  }
}

const refresh = () => render().catch((err) => log.error('显示 AI 建议失败', err));
onKeyChanged(KEYS.AI_STATE, refresh);
refresh();
