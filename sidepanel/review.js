// 侧边栏「待办」页里的「待我审核」（v0.18.0 按资料分：主页 / 视频 / 报名，不分先后；另有人工讲解）、「资料齐了」「阶段补判」
// 「该问收货」「该回访」「识别到新值」「未识别号码」分组（AI 草稿在 drafts.js）。
// 按变成待审核的时间排（等得最久的在前），显示等了多久；点名字跳到 WhatsApp 里的对话。
// 所有操作交给后台（background/coop.js 的 reviewAction / startExplain、background/ai-reply.js 的补判），合作阶段经过 ds.changeStage。
import * as ds from '../datasource/index.js';
import { COOP, REVIEW, REVIEW_KEYS, REVIEW_COL, REVIEW_LABEL, reviewOf, mapOldStage } from '../datasource/index.js';
import { reviewsReady, COLLECTING_STAGES } from '../shared/flow.js';
import { KEYS, get, onKeyChanged } from '../shared/storage.js';
import { getCoopState } from '../shared/coop-state.js';
import { prefixOf, linkOf, findLinks, REVIEW_PREFIX, CHECK_PREFIX, PRODUCT_PREFIX } from '../shared/coop-detect.js';
import { withTimeout } from '../content/drivers/common.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('侧边栏');
const $ = (id) => document.getElementById(id);

export async function call(type, data) {
  const res = await withTimeout(chrome.runtime.sendMessage({ type, ...data }), 60_000, '后台没有响应');
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

/** 等了多久：「3 分钟」「2 小时」「1 天 4 小时」。 */
export function waited(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天${h % 24 ? ` ${h % 24} 小时` : ''}`;
}

export const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return e;
};

/** 一个按钮：点了执行 fn，失败弹提示。 */
export function actionButton(text, fn, cls = 'small-btn') {
  const btn = el('button', { type: 'button', className: cls, textContent: text });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      log.warn(`「${text}」失败`, err.message);
      alert(`${text}失败：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
  return btn;
}

const ask = (question, def = '') => {
  const v = prompt(question, def);
  return v === null ? null : v.trim();
};

/**
 * 「开始讲解产品」（对话页、待办、数据表共用）：还缺资料时列出来让我确认，确认了照样开始。返回是否开始了。
 */
export async function startExplain(phone, who = '') {
  const res = await call('coop:startExplain', { phone });
  if (res.started) return true;
  if (!res.missing?.length) return false;
  if (!confirm(`${who || `尾号 ${String(phone).slice(-4)}`} 还缺：\n${res.missing.map((m) => `· ${m}`).join('\n')}\n\n仍然开始讲解产品？（合作阶段改成「${COOP.manual}」）`)) return false;
  await call('coop:startExplain', { phone, force: true });
  return true;
}

/** 飞书表格缺审核列：这次的审核状态只存在这台电脑。 */
export function notifyLocal(cols) {
  alert(`飞书表格缺少列：${cols.join('、')}。\n这次的审核状态只存在这台电脑上，换电脑看不到。请在飞书表格里加上这几列（列名一字不差）。`);
}

/** 三项资料现在的状态（一行小字）。 */
export function reviewLine(r) {
  return el('div', { className: 'muted review-states', textContent: REVIEW_KEYS.map((k) => `${REVIEW_LABEL[k]} ${reviewOf(r, k)}`).join(' · ') });
}

/** 每一项资料的审核按钮。kind：profile / video / signup / manual，r 是记录。 */
function buttonsFor(kind, r) {
  const who = r.客户名 || r.手机号;
  const review = async (action, extra = {}) => {
    const res = await call('coop:review', { phone: r.手机号, item: kind, action, ...extra });
    if (res.local?.length) notifyLocal(res.local);
  };
  if (kind === 'profile') {
    return [
      actionButton('通过', async () => {
        const policy = ask(`给 ${who} 的合作政策（必填，会写进「合作政策」列）：`, r.合作政策 || '');
        if (policy === null) return;
        if (!policy) throw new Error('合作政策不能为空');
        await review('pass', { policy });
      }, 'primary small-btn'),
      actionButton('退回', async () => {
        const reason = ask(`哪里有误？（写进「审核备注」，主页审核改成「${REVIEW.BACK}」，AI 会按原因请对方重发）`);
        if (reason === null) return;
        await review('back', { reason });
      }),
      actionButton('不通过', async () => {
        const reason = ask(`${who} 不通过的原因（写进「审核备注」，合作阶段改为「${COOP.unqualified}」）：`);
        if (reason === null) return;
        await review('reject', { reason });
      }),
    ];
  }
  if (kind === 'video') {
    return [
      actionButton('通过', () => review('pass'), 'primary small-btn'),
      actionButton('请对方重录', async () => {
        const reason = ask(`请 ${who} 重录的原因（写进「审核备注」，视频审核改成「${REVIEW.BACK}」）：`);
        if (reason === null) return;
        await review('redo', { reason });
      }),
      actionButton('标记骗子', async () => {
        if (!confirm(`把 ${who} 标记为骗子？\n合作阶段改为「${COOP.scam}」，号码加入黑名单，永不再联系。`)) return;
        if (!confirm(`再确认一次：${who}（尾号 ${String(r.手机号).slice(-4)}）是骗子？`)) return;
        await review('scam');
      }, 'danger small-btn'),
    ];
  }
  if (kind === 'signup') {
    return [actionButton('确认已报名', () => review('pass'), 'primary small-btn'), actionButton('没收到，退回', () => review('back'))];
  }
  if (kind === 'manual') {
    return [actionButton('已下单', () => review('ordered'), 'primary small-btn')];
  }
  return [];
}

/** 一条：名字（点了跳到对话）、尾号、等了多久、补充信息、按钮。 */
export function item(r, { wait, badge = wait ? `等了 ${wait}` : '', extra = [], buttons = [] }) {
  const name = el('a', { href: '#', className: 'review-name', textContent: r.客户名 || r.手机号, title: '在 WhatsApp 里打开对话' });
  name.addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      await call('coop:openChat', { phone: r.手机号 });
    } catch (err) {
      alert(`打开对话失败：${err.message}`);
    }
  });
  const head = el('div', { className: 'review-head' }, name, el('span', { className: 'muted', textContent: `尾号 ${String(r.手机号).slice(-4)}` }), badge ? el('span', { className: 'badge', textContent: badge }) : null);
  const box = el('div', { className: 'review' }, head, ...extra);
  if (buttons.length) box.append(el('div', { className: 'row-actions' }, ...buttons));
  return box;
}

const safeLink = (url) => (/^https?:\/\/[^\s]+$/i.test(url || '') ? url : '');
const anchor = (url, text = url) => el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: text });
const PREFIX_NOTE = {
  [REVIEW_PREFIX]: '评论链接，点开后进评论者主页核对',
  [CHECK_PREFIX]: '短链接或认不出类型，点开核对',
  [PRODUCT_PREFIX]: '商品链接，达人可能发错了',
};
/** 一列的值：去掉前缀后是链接就可以点开；@用户名链到 TikTok 主页；有前缀的注明是什么。 */
function linkLine(label, value) {
  const prefix = prefixOf(value);
  const raw = linkOf(value);
  if (!raw) return el('div', { className: 'muted', textContent: `${label}：（空）` });
  const href = safeLink(raw) || (/^@[\w.]+$/.test(raw) ? `https://www.tiktok.com/${raw}` : '');
  const line = href ? el('div', {}, `${label}：`, anchor(href, raw)) : el('div', { textContent: `${label}：${raw}` });
  if (prefix) line.append(el('div', { className: 'muted', textContent: PREFIX_NOTE[prefix] }));
  return line;
}

const fmtTime = (at) => {
  const d = new Date(at);
  return Number.isFinite(at) ? `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
};
const MEDIA = { image: '[图片]', video: '[视频]', ptv: '[视频]', audio: '[语音]', ptt: '[语音]', document: '[文件]', sticker: '[贴纸]' };

// 对方最近几条消息：从 WhatsApp 页面实时读（chat:recent），只在这里显示，不存、不写日志。同一个号码 2 分钟内不重读（有新消息时重读）。
const recentCache = new Map();
const RECENT_TTL = 2 * 60_000;
const RECENT_SHOW = 5;
const RECENT_MORE = 30;
/** 这个号码最近的聊天（双方的都有，从旧到新）：{ at, items } 或 { at, error }。2 分钟内、没有新消息时用缓存。 */
function readChat(phone, lastIncomingAt = 0) {
  const cached = recentCache.get(phone);
  if (cached && Date.now() - cached.at < RECENT_TTL && cached.at >= lastIncomingAt) return { cached };
  const promise = call('coop:recentMessages', { phone, limit: 60 })
    .then((res) => (res.error ? { at: Date.now(), error: res.error } : { at: Date.now(), items: res.messages || [] }))
    .catch((err) => ({ at: Date.now(), error: err.message }))
    .then((c) => {
      recentCache.set(phone, c);
      return c;
    });
  return { promise };
}

export function recentBox(phone, lastIncomingAt = 0) {
  const box = el('div', { className: 'review-msgs' });
  let more = false;
  const paint = (c) => {
    if (c.error) return box.replaceChildren(el('div', { className: 'muted', textContent: `读不到最近消息：${c.error}` }));
    const theirs = c.items.filter((m) => !m.fromMe);
    if (!theirs.length) return box.replaceChildren(el('div', { className: 'muted', textContent: '对方最近没有消息' }));
    const shown = theirs.slice(-(more ? RECENT_MORE : RECENT_SHOW));
    const nodes = [
      el('div', { className: 'muted', textContent: `对方最近的消息（${shown.length}）：` }),
      ...shown.map((m) => el('div', { className: 'review-msg' }, el('span', { className: 'muted', textContent: `${fmtTime(m.at)} ` }), String(m.text || '').slice(0, 300) || MEDIA[m.type] || `[${m.type || '消息'}]`)),
    ];
    if (!more && theirs.length > RECENT_SHOW) {
      const btn = el('button', { type: 'button', className: 'link-btn', textContent: '显示更多' });
      btn.addEventListener('click', () => {
        more = true;
        paint(c);
      });
      nodes.push(btn);
    }
    box.replaceChildren(...nodes);
  };
  const { cached, promise } = readChat(phone, lastIncomingAt);
  if (cached) {
    paint(cached);
    return box;
  }
  box.append(el('div', { className: 'muted', textContent: '正在读取对方最近的消息…' }));
  promise.then(paint);
  return box;
}

/**
 * 报名：报名链接发了没有（按聊天记录判断：最近的聊天里我发出的消息里有没有链接；插件没有单独记报名链接）、
 * 对方最近一条消息的时间（后台记的，不用读页面）。since：变成待审核的时间。
 */
function signupBox(phone, since, lastIncomingAt = 0) {
  const box = el('div', {});
  const last = el('div', { className: 'muted', textContent: `对方最近消息：${lastIncomingAt ? fmtTime(lastIncomingAt) : '还没有'}${lastIncomingAt && since && lastIncomingAt > since ? '（标记待审核之后发的，可以去后台核对）' : ''}` });
  const sent = el('div', { className: 'muted', textContent: '报名链接：正在读取聊天记录…' });
  box.append(sent, last);
  const paint = (c) => {
    if (c.error) {
      sent.textContent = `报名链接：读不到聊天记录（${c.error}）`;
      return;
    }
    const mine = c.items.filter((m) => m.fromMe && findLinks(m.text).length);
    if (mine.length) {
      const m = mine[mine.length - 1];
      sent.className = 'muted';
      sent.textContent = `报名链接：已发（${fmtTime(m.at)} 我发过链接，按聊天记录判断）`;
    } else {
      sent.className = 'review-warn';
      sent.textContent = '报名链接：最近的聊天里没看到我发过链接';
    }
  };
  const { cached, promise } = readChat(phone, lastIncomingAt);
  if (cached) paint(cached);
  else promise.then(paint);
  return box;
}

/** 链接列表（对方发来的、聊天记录里找到的），带时间。 */
function linksBox(links) {
  if (!links.length) return null;
  const fromHistory = links.some((l) => l.history);
  return el(
    'div',
    {},
    el('div', { className: 'muted', textContent: `${fromHistory ? '对方发来的链接（含历史里找到的）' : '对方发来的链接'}（${links.length}）：` }),
    ...links.map((l) => el('div', { className: 'review-link' }, el('span', { className: 'muted', textContent: `${fmtTime(l.at)}${l.history ? ' 历史' : ''} ` }), safeLink(l.url) ? anchor(l.url) : l.url)),
  );
}

function extraFor(kind, r, contact, since = null) {
  const lastIn = contact?.lastIncomingAt || 0;
  const note = r.审核备注 ? el('div', { className: 'muted', textContent: `审核备注：${r.审核备注}` }) : null;
  if (kind === 'profile') {
    const missing = [!String(r['TK 账号'] ?? '').trim() && '缺 TK 账号', !String(r.亚马逊主页 ?? '').trim() && '缺亚马逊链接'].filter(Boolean);
    return [
      reviewLine(r),
      missing.length ? el('div', { className: 'review-warn', textContent: `${missing.join(' · ')}（可以照样通过）` }) : null,
      linkLine('亚马逊主页', r.亚马逊主页),
      linkLine('TK 账号', r['TK 账号']),
      linksBox(contact?.signals?.links || []),
      recentBox(r.手机号, lastIn),
    ].filter(Boolean);
  }
  if (kind === 'video') {
    const at = contact?.signals?.video?.at;
    return [reviewLine(r), el('div', { className: 'muted', textContent: `视频在 WhatsApp 对话里${at ? `（${fmtTime(at)} 发来的）` : ''}，点名字打开后核对。` }), note, recentBox(r.手机号, lastIn)].filter(Boolean);
  }
  if (kind === 'signup') return [reviewLine(r), signupBox(r.手机号, since, lastIn)];
  return [reviewLine(r), note].filter(Boolean);
}

/** 「待办」里的一个分组：没有内容整个隐藏；n 是标题上的数量（也计入「待办」标签上的总数）。 */
function fillGroup(key, nodes, n = nodes.length) {
  const card = $(`${key}Card`);
  $(`${key}List`).replaceChildren(...nodes);
  card.hidden = !nodes.length;
  card.dataset.n = String(n);
  $(`${key}Count`).textContent = n ? `（${n}）` : '';
}

export async function renderReview() {
  const [records, coop, ar] = await Promise.all([ds.listAll(), getCoopState(), get(KEYS.AUTOREPLY_STATE, null)]);
  const now = Date.now();
  const enteredAt = (r) => {
    const s = coop.stageAt[r.手机号];
    return s && s.stage === mapOldStage(r.合作阶段) ? s.at : null;
  };
  // 待我审核：主页 / 视频 / 报名各一组（按变成待审核的时间），最后是人工讲解（长期人工阶段，不计入数量）
  const review = [];
  let reviewN = 0;
  const scanPhones = [];
  for (const kind of REVIEW_KEYS) {
    const col = REVIEW_COL[kind];
    const rows = records
      .filter((r) => reviewOf(r, kind) === REVIEW.PENDING && !COOP.endStages.includes(mapOldStage(r.合作阶段)))
      .map((r) => ({ r, at: coop.reviewAt[r.手机号]?.[col] ?? null }))
      .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
    if (!rows.length) continue;
    reviewN += rows.length;
    review.push(el('div', { className: 'review-group', textContent: `${REVIEW_LABEL[kind]}（${rows.length}）` }));
    for (const { r, at } of rows.slice(0, 20)) {
      review.push(item(r, { wait: at ? waited(now - at) : '', extra: extraFor(kind, r, ar?.contacts?.[r.手机号], at), buttons: buttonsFor(kind, r) }));
      scanPhones.push(r.手机号);
    }
  }
  const manual = records
    .filter((r) => mapOldStage(r.合作阶段) === COOP.manual)
    .map((r) => ({ r, at: enteredAt(r) }))
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  if (manual.length) {
    review.push(el('div', { className: 'review-group', textContent: `${COOP.manual}（${manual.length}）` }));
    for (const { r, at } of manual.slice(0, 20)) review.push(item(r, { wait: at ? waited(now - at) : '', extra: extraFor('manual', r, ar?.contacts?.[r.手机号], at), buttons: buttonsFor('manual', r) }));
  }
  fillGroup('review', review, reviewN);
  scanHistoryOnce(scanPhones);
  // 资料齐了：三项都已通过、还在已建联 / 收集资料（v0.18.0）
  const ready = records
    .filter((r) => reviewsReady(r) && COLLECTING_STAGES.includes(mapOldStage(r.合作阶段)))
    .map((r) =>
      item(r, {
        badge: coop.readyNotified[r.手机号] ? `齐了 ${waited(now - coop.readyNotified[r.手机号]) || '刚刚'}` : '',
        extra: [reviewLine(r), r.合作政策 ? el('div', { className: 'muted', textContent: `合作政策：${r.合作政策}` }) : null].filter(Boolean),
        buttons: [actionButton('开始讲解产品', () => startExplain(r.手机号, r.客户名), 'primary small-btn')],
      }),
    );
  fillGroup('ready', ready);
  // 阶段补判：AI 对空阶段老联系人的判断，等我确认（v0.18.0）
  await renderInits(records);
  // 该问收货
  const receipt = Object.entries(coop.receipt)
    .filter(([, e]) => e.dueAt)
    .sort((a, b) => a[1].dueAt - b[1].dueAt)
    .map(([phone, e]) =>
      item(records.find((x) => x.手机号 === phone) || { 手机号: phone }, {
        badge: `下单 ${waited(now - e.orderedAt)}`,
        extra: [el('div', { className: 'muted', textContent: `下单后第 ${e.days[e.sent - 1]} 天的提醒（第 ${e.sent}/${e.days.length} 次）。收到了就把合作阶段改成「${COOP.received}」。` })],
        buttons: [actionButton('已问过', () => call('coop:receiptAsked', { phone }))],
      }),
    );
  fillGroup('receipt', receipt);
  // 该回访：AI 建议的回访到期了（v0.17.0）
  const revisit = Object.entries(coop.revisit || {})
    .filter(([, e]) => e.due <= now)
    .sort((a, b) => a[1].due - b[1].due)
    .map(([phone, e]) =>
      item(records.find((x) => x.手机号 === phone) || { 手机号: phone, 客户名: e.name }, {
        badge: `到期 ${waited(now - e.due) || '刚刚'}`,
        extra: [el('div', { className: 'muted', textContent: `AI 建议 ${e.days} 天后回访（当时合作阶段「${e.stage || '空'}」）` })],
        buttons: [actionButton('已回访', () => call('coop:revisitDone', { phone }), 'primary small-btn')],
      }),
    );
  fillGroup('revisit', revisit);
  // 识别到新值（表里已经有，对方又发来不一样的）
  const pendings = Object.entries(ar?.contacts || {}).flatMap(([phone, c]) => Object.entries(c.signals?.pending || {}).map(([column, p]) => ({ phone, column, ...p })));
  const newValue = [];
  for (const p of pendings.sort((a, b) => a.at - b.at)) {
    const r = records.find((x) => x.手机号 === p.phone);
    if (!r) continue;
    newValue.push(
      item(r, {
        extra: [el('div', { className: 'muted', textContent: `${p.column}：表里是 ${r[p.column] || '（空）'}` }), linkLine('新发来', p.value)],
        buttons: [actionButton('用新值', () => call('coop:chooseValue', { phone: p.phone, column: p.column, use: true }), 'primary small-btn'), actionButton('忽略', () => call('coop:chooseValue', { phone: p.phone, column: p.column, use: false }))],
      }),
    );
  }
  fillGroup('newValue', newValue);
  // 认不出号码的 @lid 对话：我手动关联号码（关联后那条消息按这个号码重新处理）
  const unknown = (ar?.unknown || []).map((u) => {
    const head = el('div', { className: 'review-head' }, el('span', { className: 'review-name', textContent: u.name || '（没有昵称）' }), el('span', { className: 'badge', textContent: fmtTime(u.at) }));
    return el(
      'div',
      { className: 'review' },
      head,
      el('div', { className: 'review-msg', textContent: u.text || `[${u.msgType || '消息'}]` }),
      el(
        'div',
        { className: 'row-actions' },
        actionButton('关联号码', async () => {
          const phone = ask(`「${u.name || '这个人'}」的手机号（带国家区号，只填数字）：`);
          if (!phone) return;
          await call('coop:linkLid', { chatId: u.chatId, phone });
        }, 'primary small-btn'),
        actionButton('忽略', () => call('coop:ignoreUnknown', { chatId: u.chatId })),
      ),
    );
  });
  const unknownN = unknown.length;
  if (unknownN) unknown.unshift(el('div', { className: 'muted group-note', textContent: 'WhatsApp 隐藏了这些人的号码（@lid 对话），插件查不到。在 WhatsApp 里认出是谁后，填上号码关联。' }));
  fillGroup('unknown', unknown, unknownN);
  document.dispatchEvent(new CustomEvent('wa-todo-changed'));
}

// 显示资料卡片时扫描一次聊天历史（后台同一号码 24 小时一次；这里每个侧边栏页面每个号码只发一次）
const scanned = new Set();
function scanHistoryOnce(phones) {
  for (const phone of phones) {
    if (scanned.has(phone)) continue;
    scanned.add(phone);
    call('history:scan', { phone }).catch((err) => log.warn('扫描聊天历史失败', err.message));
  }
}

// ---------- 阶段补判（v0.18.0） ----------

const initEditing = new Map(); // 正在编辑的补判回复：号码 → 文字（重画时保留）

async function renderInits(records) {
  let items = [];
  try {
    items = (await call('ai:inits', {})).items || [];
  } catch (err) {
    log.warn('读取阶段补判失败', err.message);
  }
  const nodes = items.map((it) => initCard(it, records.find((r) => r.手机号 === it.phone) || { 手机号: it.phone, 客户名: it.name }));
  fillGroup('init', nodes);
}

function initCard(it, r) {
  const option = (key, label) => {
    const box = el('input', { type: 'checkbox', checked: true });
    box.dataset.key = key;
    return el('label', { className: 'draft-sugg-item' }, box, ` ${label}`);
  };
  const extra = [];
  if (!it.ok) {
    extra.push(el('div', { className: 'review-warn', textContent: `校验没通过：${(it.errors || []).join('；')}` }));
    return item(r, { badge: 'AI 补判', extra, buttons: [actionButton('忽略', () => call('ai:ignoreInit', { phone: it.phone, id: it.id }))] });
  }
  if (it.reason) extra.push(el('div', { className: 'muted', textContent: `AI：${it.reason}` }));
  const checks = el('div', { className: 'draft-sugg' }, el('div', { className: 'muted', textContent: '勾选的会写进数据表：' }), option('stage', `合作阶段 → ${it.stage}（必选）`));
  const pending = Object.entries(it.reviews || {})
    .filter(([, v]) => v === REVIEW.PENDING)
    .map(([c]) => c);
  if (pending.length) checks.append(option('reviews', `${pending.join('、')} → 待审核（进「待我审核」）`));
  // 想要别的产品（v0.18.2）：默认勾上，确认后写进「想要的产品」
  if (it.wantedProduct && it.wantedProduct !== String(r.想要的产品 ?? '').trim()) checks.append(option('wantedProduct', `想要的产品 → ${it.wantedProduct}`));
  extra.push(checks);
  let text = null;
  if (it.reply) {
    text = el('textarea', { className: 'draft-text', rows: 4, value: initEditing.get(it.phone) ?? it.reply });
    text.addEventListener('input', () => initEditing.set(it.phone, text.value));
    extra.push(el('div', { className: 'muted', textContent: 'AI 写的回复（可以改）：' }), text);
  } else extra.push(el('div', { className: 'muted', textContent: it.lastFromThem ? 'AI 认为现在不用回复。' : '最后一条是我发的，不用回复。' }));
  const imgs = (it.images || []).map((i) => {
    const box = el('input', { type: 'checkbox', checked: true });
    box.dataset.img = i.id;
    return el('label', { className: 'draft-sugg-item' }, box, ` 图片：${i.name}`);
  });
  if (imgs.length) extra.push(el('div', { className: 'draft-sugg' }, ...imgs));
  const chosen = () => [...checks.querySelectorAll('input[data-key]')].filter((b) => b.checked).map((b) => b.dataset.key);
  const imageIds = () => imgs.map((l) => l.querySelector('input')).filter((b) => b.checked).map((b) => b.dataset.img);
  const confirmInit = async (send) => {
    if (!chosen().includes('stage')) throw new Error('要先勾选合作阶段');
    const res = await call('ai:confirmInit', { phone: it.phone, id: it.id, chosen: chosen(), send, text: text?.value || '', imageIds: imageIds() });
    initEditing.delete(it.phone);
    if (res.sendError) alert(`阶段已经写进表格，但回复没发出去：${res.sendError}`);
  };
  const buttons = [];
  if (text) buttons.push(actionButton('确认并发送', () => confirmInit(true), 'primary small-btn'));
  buttons.push(actionButton(text ? '只确认，不回复' : '确认', () => confirmInit(false), text ? 'small-btn' : 'primary small-btn'));
  buttons.push(
    actionButton('忽略', async () => {
      await call('ai:ignoreInit', { phone: it.phone, id: it.id });
      initEditing.delete(it.phone);
    }),
  );
  return item(r, { badge: 'AI 补判', extra, buttons });
}

let painting = false;
function refresh() {
  // 正在编辑补判回复时不重画（和草稿一样）
  const active = document.activeElement;
  if (active?.tagName === 'TEXTAREA' && active.closest?.('#initList')) return;
  if (painting) return;
  painting = true;
  renderReview()
    .catch((err) => log.error('显示「待我审核」失败', err))
    .finally(() => {
      painting = false;
    });
}

onKeyChanged(KEYS.AI_INIT, refresh);
onKeyChanged(KEYS.COOP_STATE, refresh);
onKeyChanged(KEYS.AUTOREPLY_STATE, refresh);
ds.onChange(refresh);
refresh();
setInterval(refresh, 60_000); // 等待时间每分钟更新
