// 侧边栏：「待审核视频」（达人发来视频链接后的审核清单）和「最近动作」（阶段自动推进、视频审核、人工接管，可撤销）。
import * as ds from '../datasource/index.js';
import { COOP } from '../datasource/index.js';
import { KEYS, getSettings, onKeyChanged } from '../shared/storage.js';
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

const KIND_LABEL = { reply: '自动回复', stage: '阶段', takeover: '人工', review: '审核', nudge: '提醒', replyfollow: '跟进' }; // 旧版的动作（自动回复、停留提醒、回复后跟进）照样显示

async function renderActions() {
  const { actions } = await getCoopState();
  const ul = $('actionList');
  ul.replaceChildren();
  if (!actions.length) {
    ul.append(Object.assign(document.createElement('li'), { className: 'muted', textContent: '暂无' }));
    return;
  }
  for (const a of actions.slice(0, 12)) {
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
    ul.append(li);
  }
}

/** 待审核视频：合作阶段是「视频已发布」、审核结果还不是「通过」的达人。 */
async function renderReviews() {
  const settings = await getSettings();
  const co = COOP;
  const card = $('reviewCard');
  if (!co.video) {
    card.hidden = true;
    return;
  }
  const records = (await ds.listAll()).filter((r) => String(r.合作阶段 ?? '').trim() === co.video && String(r.视频审核结果 ?? '').trim() !== '通过');
  card.hidden = !records.length;
  const list = $('reviewList');
  list.replaceChildren();
  const brands = settings.brands || [];
  for (const r of records.slice(0, 10)) {
    const brand = brands.find((b) => b.name.toLowerCase() === String(r.合作品牌 ?? '').trim().toLowerCase());
    const box = document.createElement('div');
    box.className = 'review';
    const head = document.createElement('div');
    head.className = 'review-head';
    head.append(Object.assign(document.createElement('strong'), { textContent: r.客户名 || r.手机号 }));
    if (r.视频审核结果) head.append(Object.assign(document.createElement('span'), { className: 'badge', textContent: r.视频审核结果 }));
    const link = document.createElement('a');
    link.href = /^https:\/\/([\w-]+\.)*tiktok\.com\//i.test(r.视频链接 || '') ? r.视频链接 : '#';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = r.视频链接 ? '打开视频' : '（没有视频链接）';
    head.append(link);
    const checks = [
      `@了品牌账号${brand?.account ? `（${brand.account}）` : ''}`,
      `带了品牌标签${brand?.tags ? `（${brand.tags}）` : ''}`,
      `打开了内容披露或带 ${brand?.disclosure || '#ad / #gifted'}`,
    ].map((label) => {
      const l = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      l.append(cb, ' ', label);
      return l;
    });
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    const pass = Object.assign(document.createElement('button'), { type: 'button', className: 'primary small-btn', textContent: `通过${co.done ? `（改为「${co.done}」）` : ''}` });
    const revise = Object.assign(document.createElement('button'), { type: 'button', className: 'small-btn', textContent: '需修改' });
    pass.addEventListener('click', async () => {
      const unchecked = checks.filter((l) => !l.querySelector('input').checked).length;
      if (unchecked && !confirm(`还有 ${unchecked} 项没勾选，确定审核通过吗？`)) return;
      pass.disabled = true;
      try {
        await call('coop:review', { phone: r.手机号, pass: true });
      } catch (err) {
        pass.disabled = false;
        alert(`保存失败：${err.message}`);
      }
    });
    revise.addEventListener('click', async () => {
      revise.disabled = true;
      try {
        await call('coop:review', { phone: r.手机号, pass: false });
      } catch (err) {
        revise.disabled = false;
        alert(`保存失败：${err.message}`);
      }
    });
    actions.append(pass, revise);
    box.append(head, ...checks, actions);
    list.append(box);
  }
}

function refresh() {
  renderActions().catch((err) => log.error('显示最近动作失败', err));
  renderReviews().catch((err) => log.error('显示待审核视频失败', err));
}

onKeyChanged(KEYS.COOP_STATE, refresh);
onKeyChanged(KEYS.SETTINGS, refresh);
ds.onChange(refresh);
refresh();
