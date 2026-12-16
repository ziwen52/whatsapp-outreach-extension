// 侧边栏「待办」→「AI 草稿」「需要你处理」（v0.17.0，草稿确认模式）：AI 写好的回复放在这里，我确认后才发送；AI 建议的阶段、收货时间、回访、想要的产品也由我勾选后才写表。
// 同一份草稿在「待办」和「对话」页里都显示，编辑内容（文字、去掉的图片、勾选）共用一份（edits），切换不会丢。
// 对方最新的消息实时从页面读（review.js 的 recentBox），不另存。所有操作交给后台（background/ai-reply.js）。
import * as ds from '../datasource/index.js';
import { KEYS, onKeyChanged } from '../shared/storage.js';
import { getImage } from '../shared/images.js';
import { isOld, DRAFT_KIND, DRAFT_STATUS } from '../shared/ai-drafts.js';
import { el, item, actionButton, recentBox, call, waited } from './review.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI草稿');
const $ = (id) => document.getElementById(id);

let drafts = []; // 最近一次从后台读到的（已复查过）
const edits = new Map(); // 草稿 id → { text, removed: Set(图片 id), chosen: Set(建议 key) }
const thumbs = new Map(); // 图片 id → object URL
let pendingRefresh = false;

const STATUS_BADGE = {
  [DRAFT_STATUS.STALE]: '已过时',
  [DRAFT_STATUS.SENDING]: '发送中',
  [DRAFT_STATUS.FAILED]: '发送失败',
  [DRAFT_STATUS.UNCONFIRMED]: '可能已发出',
};

/** 这个号码现在的草稿（「当前对话」卡片用）。 */
export const draftOf = (phone) => drafts.find((d) => d.phone === phone) || null;

function editOf(d) {
  if (!edits.has(d.id)) edits.set(d.id, { text: d.reply, removed: new Set(), chosen: new Set(d.suggestions.map((s) => s.key)) });
  return edits.get(d.id);
}

function thumb(id, onToggle, removed) {
  const img = el('img', { className: 'draft-thumb', alt: '' });
  if (thumbs.has(id)) img.src = thumbs.get(id);
  else
    getImage(id)
      .then((x) => {
        if (!x?.blob) return;
        const url = URL.createObjectURL(x.blob);
        thumbs.set(id, url);
        img.src = url;
      })
      .catch(() => {});
  const btn = el('button', { type: 'button', className: 'draft-thumb-x', textContent: removed ? '放回' : '×', title: removed ? '放回这张图片' : '不发这张图片' });
  btn.addEventListener('click', onToggle);
  return el('div', { className: `draft-img${removed ? ' removed' : ''}` }, img, btn);
}

/** 一份草稿（或「需要你处理」）的卡片。 */
export function draftCard(d, { inContact = false } = {}) {
  const e = editOf(d);
  const old = isOld(d);
  const badge = d.kind === DRAFT_KIND.HANDOFF ? '需要你处理' : STATUS_BADGE[d.status] || (old ? '较早' : `${waited(Date.now() - d.at)}前`);
  const box = item({ 手机号: d.phone, 客户名: d.name }, { badge });
  // 人工跟进中也生成的草稿（v0.18.0）：标出来，我手动回复了草稿就作废
  if (d.takeover) box.querySelector('.review-head')?.append(Object.assign(document.createElement('span'), { className: 'takeover-tag', textContent: '你正在跟进', title: '人工跟进中也生成了草稿；你在 WhatsApp 里手动回复的话，这份草稿会作废' }));
  box.classList.add('draft', `draft-${d.kind}`, `draft-${d.status}`);
  box.dataset.draftId = d.id;
  box._draft = d;
  box._opts = { inContact };
  const sync = () => syncViews(d.id, box);
  if (old) box.classList.add('draft-old');
  if (inContact) box.querySelector('.review-head')?.prepend(el('span', { className: 'draft-label', textContent: d.kind === DRAFT_KIND.HANDOFF ? 'AI：需要你处理' : 'AI 草稿' }));
  const parts = [];
  if (!inContact) parts.push(recentBox(d.phone));
  // 我让 AI 写的（v0.18.1）：显示当时的指令
  if (d.manual && d.instruction) parts.push(el('div', { className: 'draft-instruction', textContent: `你的指令：${d.instruction}` }));
  if (d.reason) parts.push(el('div', { className: 'muted', textContent: `AI 理由：${d.reason}` }));
  if (d.kind === DRAFT_KIND.REPLY) {
    const ta = el('textarea', { className: 'draft-text', rows: 4, value: e.text, disabled: d.status === DRAFT_STATUS.SENDING });
    ta.addEventListener('input', () => {
      e.text = ta.value;
      sync();
    });
    ta.addEventListener('blur', flushRefresh);
    parts.push(ta);
    if (d.images?.length) {
      const imgs = el('div', { className: 'draft-imgs' });
      const paint = () =>
        imgs.replaceChildren(
          ...d.images.map((i) =>
            thumb(i.id, () => {
              if (e.removed.has(i.id)) e.removed.delete(i.id);
              else e.removed.add(i.id);
              paint();
              sync();
            }, e.removed.has(i.id)),
          ),
        );
      paint();
      parts.push(el('div', { className: 'muted', textContent: `图片（${d.images.map((i) => i.name).filter((v, k, a) => a.indexOf(v) === k).join('、')}），点 × 不发这张：` }), imgs);
    }
  }
  if (d.suggestions?.length) {
    const list = el('div', { className: 'draft-sugg' }, el('div', { className: 'muted', textContent: 'AI 的建议（勾选的会写进数据表）：' }));
    for (const s of d.suggestions) {
      const cb = el('input', { type: 'checkbox', checked: e.chosen.has(s.key) });
      cb.addEventListener('change', () => {
        if (cb.checked) e.chosen.add(s.key);
        else e.chosen.delete(s.key);
        sync();
      });
      list.append(el('label', {}, cb, ` ${s.label}`));
    }
    parts.push(list);
  }
  if (d.error) parts.push(el('div', { className: 'draft-error', textContent: d.error }));
  if (d.status === DRAFT_STATUS.STALE) parts.push(el('div', { className: 'review-warn', textContent: '对方又发来了消息，约 2 分钟后重新生成（也可以马上点「重新生成」）' }));
  if (old && d.kind === DRAFT_KIND.REPLY) parts.push(el('div', { className: 'review-warn', textContent: `这份草稿是 ${waited(Date.now() - d.at)}前生成的，发送前会再提示一次` }));
  box.append(...parts);
  const buttons = buttonsFor(d, e);
  if (buttons.length) box.append(el('div', { className: 'row-actions' }, ...buttons));
  return box;
}

/** 同一份草稿在另一个地方（列表 / 当前对话卡片）也显示着：按共用的编辑内容重画那一份，两边一致。 */
function syncViews(id, source) {
  for (const other of document.querySelectorAll(`.draft[data-draft-id="${CSS.escape(id)}"]`)) {
    if (other !== source && other._draft) other.replaceWith(draftCard(other._draft, other._opts));
  }
}

const chosenOf = (e) => [...e.chosen];
const done = (d) => edits.delete(d.id);

function buttonsFor(d, e) {
  const base = { phone: d.phone, id: d.id };
  if (d.status === DRAFT_STATUS.SENDING) return [];
  const discard = actionButton('不用了', async () => {
    const reason = prompt('不用这份草稿的原因（可以不填，会写进 AI 日志）：', '');
    if (reason === null) return;
    await call('ai:discardDraft', { ...base, reason: reason.trim() });
    done(d);
  });
  const applyOnly = actionButton('只应用建议，不回复', async () => {
    if (!e.chosen.size) throw new Error('没有勾选建议');
    const res = await call('ai:applyDraft', { ...base, chosen: chosenOf(e) });
    done(d);
    if (res.notes?.length) alert(res.notes.join('\n'));
  });
  if (d.kind === DRAFT_KIND.HANDOFF) {
    return [d.suggestions?.length ? applyOnly : null, actionButton('关闭', async () => (await call('ai:dismissHandoff', base), done(d)))].filter(Boolean);
  }
  const send = (retry) => async () => {
    const text = String(e.text ?? '').trim();
    if (!text) throw new Error('回复是空的');
    if (isOld(d) && !confirm(`这份草稿是 ${waited(Date.now() - d.at)}前生成的（超过 24 小时），对话可能已经变了。确定还要发送吗？`)) return;
    await call('ai:sendDraft', { ...base, text, imageIds: d.images.map((i) => i.id).filter((id) => !e.removed.has(id)), chosen: chosenOf(e), retry });
  };
  if (d.status === DRAFT_STATUS.UNCONFIRMED) {
    return [
      actionButton('确认已发出', async () => (await call('ai:confirmSent', base), done(d)), 'primary small-btn'),
      actionButton('确认没发出，重试', async () => {
        if (!confirm('确定在 WhatsApp 对话里看过、这条没有发出去？重试会再发一次。')) return;
        await send(true)();
      }),
      discard,
    ];
  }
  const regen = actionButton('重新生成', async () => {
    await call('ai:regenerate', base);
    done(d);
  });
  if (d.status === DRAFT_STATUS.STALE) return [regen, discard];
  return [actionButton(d.status === DRAFT_STATUS.FAILED ? '重试发送' : '发送', send(d.status === DRAFT_STATUS.FAILED), 'primary small-btn'), applyOnly, regen, discard];
}

/** 正在编辑（焦点在草稿的输入框里）时不重画，失焦后补上。 */
function editing() {
  const a = document.activeElement;
  return Boolean(a?.closest?.('.draft') && /^(TEXTAREA|INPUT)$/.test(a.tagName));
}
function flushRefresh() {
  if (pendingRefresh) setTimeout(refresh, 0);
}

export async function renderDrafts() {
  const res = await call('ai:drafts', {});
  drafts = res.drafts || [];
  for (const id of [...edits.keys()]) if (!drafts.some((d) => d.id === id)) edits.delete(id);
  // 「待办」里两个分组：回复草稿、需要你处理（没有内容的整个隐藏）
  for (const [key, kind] of [['draft', DRAFT_KIND.REPLY], ['handoff', DRAFT_KIND.HANDOFF]]) {
    const list = drafts.filter((d) => d.kind === kind);
    const card = $(`${key}Card`);
    card.hidden = !list.length;
    card.dataset.n = String(list.length);
    $(`${key}List`).replaceChildren(...list.map((d) => draftCard(d)));
    $(`${key}Count`).textContent = list.length ? `（${list.length}）` : '';
  }
  document.dispatchEvent(new CustomEvent('wa-todo-changed'));
  document.dispatchEvent(new CustomEvent('wa-drafts-changed'));
}

async function refresh() {
  if (editing()) {
    pendingRefresh = true;
    return;
  }
  pendingRefresh = false;
  try {
    await renderDrafts();
  } catch (err) {
    log.warn('显示 AI 草稿失败', err.message);
  }
}

onKeyChanged(KEYS.AI_DRAFTS, refresh);
onKeyChanged(KEYS.SETTINGS, refresh);
ds.onChange(refresh); // 阶段改了、删了记录：后台读取时复查，作废不符合条件的
document.addEventListener('focusout', () => setTimeout(() => !editing() && flushRefresh(), 0));
refresh();
setInterval(refresh, 60_000); // 「几分钟前」「较早」每分钟更新；顺便复查（阶段变了、进黑名单的作废）
