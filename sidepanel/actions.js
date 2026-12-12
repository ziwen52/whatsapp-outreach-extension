// 侧边栏「最近动作」（「待办」→「记录」里）：识别规则填表和推进、审核、人工接管、建档，能撤销的可以一键撤销。「待我审核」在 review.js。
import { KEYS, onKeyChanged } from '../shared/storage.js';
import { getCoopState } from '../shared/coop-state.js';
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

const KIND_LABEL = { reply: '自动回复', stage: '阶段', takeover: '人工', review: '审核', nudge: '提醒', replyfollow: '跟进', ai: 'AI' }; // 旧版的动作（自动回复、停留提醒、回复后跟进）照样显示

/** 最近动作的列表项（能撤销的带「撤销」）。「待办」→「记录」和「对话」卡片（按号码筛选）共用。 */
export function actionItems(actions, limit = 12) {
  if (!actions.length) return [Object.assign(document.createElement('li'), { className: 'muted', textContent: '暂无' })];
  return actions.slice(0, limit).map((a) => {
    const li = document.createElement('li');
    li.className = `action ${a.kind}${a.undone ? ' undone' : ''}`;
    const text = document.createElement('span');
    text.textContent = `${hm(a.at)} [${KIND_LABEL[a.kind] || a.kind}] ${a.name ? `${a.name}：` : ''}${a.label}${a.undone ? '（已撤销）' : ''}`;
    li.append(text);
    if (a.prev && !a.undone) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link';
      btn.textContent = '撤销';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await call('coop:undo', { id: a.id });
        } catch (err) {
          btn.disabled = false;
          log.error('撤销失败', err);
          alert(`撤销失败：${err.message}`);
        }
      });
      li.append(btn);
    }
    return li;
  });
}

async function renderActions() {
  const { actions } = await getCoopState();
  $('actionList').replaceChildren(...actionItems(actions));
}

function refresh() {
  renderActions().catch((err) => log.error('显示最近动作失败', err));
}

onKeyChanged(KEYS.COOP_STATE, refresh);
refresh();
