// 侧边栏「待我审核」（v0.15.0）：三个关卡（资料待审核、视频待审核、报名待确认）、人工讲解（下单）、该问收货的、识别到的新值。
// 按进入阶段的时间排（等得最久的在前），显示等了多久；点名字跳到 WhatsApp 里的对话。
// 所有操作交给后台（background/coop.js 的 reviewAction 等），合作阶段经过 ds.changeStage，带 by = me。
import * as ds from '../datasource/index.js';
import { COOP } from '../datasource/index.js';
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

/** 每个阶段的按钮。r 是记录。 */
function buttonsFor(gate, r) {
  const who = r.客户名 || r.手机号;
  const review = (action, extra = {}) => call('coop:review', { phone: r.手机号, gate, action, ...extra });
  if (gate === COOP.profileReview) {
    return [
      actionButton('通过', async () => {
        const policy = ask(`给 ${who} 的合作政策（必填，会写进「合作政策」列）：`, r.合作政策 || '');
        if (policy === null) return;
        if (!policy) throw new Error('合作政策不能为空');
        await review('pass', { policy });
      }, 'primary small-btn'),
      actionButton('不通过', async () => {
        const reason = ask(`${who} 不通过的原因（写进「审核备注」，合作阶段改为「${COOP.unqualified}」）：`);
        if (reason === null) return;
        await review('reject', { reason });
      }),
      actionButton('资料有误，退回', async () => {
        const reason = ask(`哪里有误？（写进「审核备注」，退回「${COOP.collect}」）`);
        if (reason === null) return;
        await review('back', { reason });
      }),
    ];
  }
  if (gate === COOP.videoReview) {
    return [
      actionButton('通过', () => review('pass'), 'primary small-btn'),
      actionButton('请对方重录', async () => {
        const reason = ask(`请 ${who} 重录的原因（写进「审核备注」，退回「${COOP.videoPending}」）：`);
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
  if (gate === COOP.signup) {
    return [
      actionButton('已确认报名', () => review('confirm'), 'primary small-btn'),
      actionButton('标记已填写，稍后核对', () => review('filled')),
    ];
  }
  if (gate === COOP.signupReview) {
    return [actionButton('已确认收到', () => review('confirm'), 'primary small-btn'), actionButton('没收到，退回', () => review('back'))];
  }
  if (gate === COOP.manual) {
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
/** 这个号码最近的聊天（双方的都有，从旧到新）：{ at, items } 或 { at, error }。2 分钟内、没有新消息时用缓存。 */
function readChat(phone, lastIncomingAt = 0) {
  const cached = recentCache.get(phone);
  if (cached && Date.now() - cached.at < RECENT_TTL && cached.at >= lastIncomingAt) return { cached };
  const promise = call('coop:recentMessages', { phone, limit: 30 })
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
  const paint = (c) => {
    if (c.error) return box.replaceChildren(el('div', { className: 'muted', textContent: `读不到最近消息：${c.error}` }));
    if (!c.items.some((m) => !m.fromMe)) return box.replaceChildren(el('div', { className: 'muted', textContent: '对方最近没有消息' }));
    box.replaceChildren(
      el('div', { className: 'muted', textContent: '对方最近的消息：' }),
      ...c.items.filter((m) => !m.fromMe).slice(-RECENT_SHOW).map((m) => el('div', { className: 'review-msg' }, el('span', { className: 'muted', textContent: `${fmtTime(m.at)} ` }), String(m.text || '').slice(0, 300) || MEDIA[m.type] || `[${m.type || '消息'}]`)),
    );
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
 * 待填报名：报名链接发了没有（按聊天记录判断：进入待填报名之后，我发出的消息里有没有链接；插件没有单独记报名链接）、
 * 对方最近一条消息的时间（后台记的，不用读页面）。
 */
function signupBox(phone, since, lastIncomingAt = 0) {
  const box = el('div', {});
  const last = el('div', { className: 'muted', textContent: `对方最近消息：${lastIncomingAt ? fmtTime(lastIncomingAt) : '还没有'}${lastIncomingAt && since && lastIncomingAt > since ? '（进入待填报名之后发的，可以去后台核对）' : ''}` });
  const sent = el('div', { className: 'muted', textContent: '报名链接：正在读取聊天记录…' });
  box.append(sent, last);
  const paint = (c) => {
    if (c.error) {
      sent.textContent = `报名链接：读不到聊天记录（${c.error}）`;
      return;
    }
    const mine = c.items.filter((m) => m.fromMe && (!since || !Number.isFinite(m.at) || m.at >= since) && findLinks(m.text).length);
    if (mine.length) {
      const m = mine[mine.length - 1];
      sent.className = 'muted';
      sent.textContent = `报名链接：已发（${fmtTime(m.at)} 我发过链接，按聊天记录判断）`;
    } else {
      sent.className = 'review-warn';
      sent.textContent = since ? '报名链接：进入待填报名之后还没看到我发过链接' : '报名链接：最近的聊天里没看到我发过链接';
    }
  };
  const { cached, promise } = readChat(phone, lastIncomingAt);
  if (cached) paint(cached);
  else promise.then(paint);
  return box;
}

function extraFor(gate, r, contact, enteredAt = null) {
  if (gate === COOP.signup) return [signupBox(r.手机号, enteredAt, contact?.lastIncomingAt || 0)];
  if (gate === COOP.profileReview) {
    const missing = [!String(r['TK 账号'] ?? '').trim() && '缺 TK 账号', !String(r.亚马逊主页 ?? '').trim() && '缺亚马逊链接'].filter(Boolean);
    const links = contact?.signals?.links || [];
    return [
      missing.length ? el('div', { className: 'review-warn', textContent: `${missing.join(' · ')}（可以照样通过）` }) : null,
      linkLine('亚马逊主页', r.亚马逊主页),
      linkLine('TK 账号', r['TK 账号']),
      links.length
        ? el('div', {}, el('div', { className: 'muted', textContent: `对方发来的链接（${links.length}）：` }), ...links.map((l) => el('div', { className: 'review-link' }, el('span', { className: 'muted', textContent: `${fmtTime(l.at)} ` }), safeLink(l.url) ? anchor(l.url) : l.url)))
        : null,
      recentBox(r.手机号, contact?.lastIncomingAt || 0),
    ].filter(Boolean);
  }
  if (gate === COOP.videoReview) return [el('div', { className: 'muted', textContent: '视频在 WhatsApp 对话里，点名字打开后核对。' })];
  if (r.审核备注) return [el('div', { className: 'muted', textContent: `审核备注：${r.审核备注}` })];
  return [];
}

const SECTIONS = [COOP.profileReview, COOP.videoReview, COOP.signup, COOP.signupReview, COOP.manual];

export async function renderReview() {
  const [records, coop, ar] = await Promise.all([ds.listAll(), getCoopState(), get(KEYS.AUTOREPLY_STATE, null)]);
  const now = Date.now();
  const list = $('reviewList');
  list.replaceChildren();
  let count = 0;
  const enteredAt = (r) => {
    const s = coop.stageAt[r.手机号];
    return s && s.stage === r.合作阶段 ? s.at : null;
  };
  for (const gate of SECTIONS) {
    const rows = records
      .filter((r) => r.合作阶段 === gate)
      .map((r) => ({ r, at: enteredAt(r) }))
      .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
    if (!rows.length) continue;
    count += gate === COOP.manual ? 0 : rows.length;
    list.append(el('div', { className: 'review-group', textContent: `${gate}（${rows.length}）` }));
    for (const { r, at } of rows.slice(0, 20)) list.append(item(r, { wait: at ? waited(now - at) : '', extra: extraFor(gate, r, ar?.contacts?.[r.手机号], at), buttons: buttonsFor(gate, r) }));
  }
  // 该问收货的
  const due = Object.entries(coop.receipt).filter(([, e]) => e.dueAt);
  if (due.length) {
    list.append(el('div', { className: 'review-group', textContent: `该问是否收到了（${due.length}）` }));
    for (const [phone, e] of due.sort((a, b) => a[1].dueAt - b[1].dueAt)) {
      const r = records.find((x) => x.手机号 === phone) || { 手机号: phone };
      count += 1;
      list.append(
        item(r, {
          badge: `下单 ${waited(now - e.orderedAt)}`,
          extra: [el('div', { className: 'muted', textContent: `下单后第 ${e.days[e.sent - 1]} 天的提醒（第 ${e.sent}/${e.days.length} 次）。收到了就把合作阶段改成「${COOP.received}」。` })],
          buttons: [actionButton('已问过', () => call('coop:receiptAsked', { phone }))],
        }),
      );
    }
  }
  // AI 建议的回访到期了（v0.17.0）
  const revisits = Object.entries(coop.revisit || {}).filter(([, e]) => e.due <= now);
  if (revisits.length) {
    list.append(el('div', { className: 'review-group', textContent: `该回访（${revisits.length}）` }));
    for (const [phone, e] of revisits.sort((a, b) => a[1].due - b[1].due)) {
      const r = records.find((x) => x.手机号 === phone) || { 手机号: phone, 客户名: e.name };
      count += 1;
      list.append(
        item(r, {
          badge: `到期 ${waited(now - e.due) || '刚刚'}`,
          extra: [el('div', { className: 'muted', textContent: `AI 建议 ${e.days} 天后回访（当时合作阶段「${e.stage || '空'}」）。阶段变了、对方又发来消息、给 TA 发出新草稿时自动取消。` })],
          buttons: [actionButton('已回访', () => call('coop:revisitDone', { phone }), 'primary small-btn')],
        }),
      );
    }
  }
  // 识别到的新值（表里已经有，对方又发来不一样的）
  const pendings = Object.entries(ar?.contacts || {}).flatMap(([phone, c]) => Object.entries(c.signals?.pending || {}).map(([column, p]) => ({ phone, column, ...p })));
  if (pendings.length) {
    list.append(el('div', { className: 'review-group', textContent: `识别到新值（${pendings.length}）` }));
    for (const p of pendings.sort((a, b) => a.at - b.at)) {
      const r = records.find((x) => x.手机号 === p.phone);
      if (!r) continue;
      count += 1;
      list.append(
        item(r, {
          extra: [el('div', { className: 'muted', textContent: `${p.column}：表里是 ${r[p.column] || '（空）'}` }), linkLine('新发来', p.value)],
          buttons: [actionButton('用新值', () => call('coop:chooseValue', { phone: p.phone, column: p.column, use: true }), 'primary small-btn'), actionButton('忽略', () => call('coop:chooseValue', { phone: p.phone, column: p.column, use: false }))],
        }),
      );
    }
  }
  // 认不出号码的 @lid 对话：我手动关联号码（关联后那条消息按这个号码重新处理）
  const unknown = ar?.unknown || [];
  if (unknown.length) {
    list.append(el('div', { className: 'review-group', textContent: `未识别号码（${unknown.length}）` }));
    for (const u of unknown) {
      count += 1;
      const head = el('div', { className: 'review-head' }, el('span', { className: 'review-name', textContent: u.name || '（没有昵称）' }), el('span', { className: 'badge', textContent: fmtTime(u.at) }));
      const box = el(
        'div',
        { className: 'review' },
        head,
        el('div', { className: 'muted', textContent: 'WhatsApp 隐藏了这个人的号码（@lid 对话），插件查不到。在 WhatsApp 里认出是谁后，填上号码关联。' }),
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
      list.append(box);
    }
  }
  $('reviewCount').textContent = count ? `（${count}）` : '';
  $('reviewEmpty').hidden = list.childElementCount > 0;
}

function refresh() {
  renderReview().catch((err) => log.error('显示「待我审核」失败', err));
}

onKeyChanged(KEYS.COOP_STATE, refresh);
onKeyChanged(KEYS.AUTOREPLY_STATE, refresh);
ds.onChange(refresh);
refresh();
setInterval(refresh, 60_000); // 等待时间每分钟更新
