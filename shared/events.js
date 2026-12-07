// 发送日志（事件）：每次发送、收到回复、状态和意向变化都记一条，报表和话术统计都从这里算。
//
// 存储：chrome.storage.local，按天分键 events:YYYY-MM-DD（数组），另有 events_days 记录有哪些天。
//   每次写入只改当天那一个键，数据再多也不会整体重写；超过保留天数（设置 eventRetentionDays，默认 180）的天整天删除。
// 事件：{ at（毫秒）, type, phone, round, templateId, driver, field, from, to, contacted }，没有的字段不存。
//   type：新建联发送 / 跟进发送 / 收到回复 / 状态变化 / 意向变化（field 是「意向」或「阶段」）
// 另有 contacted_phones：号码 → 插件第一次发给他的时间。不随日志清理，用来判断「收到回复」是不是插件联系过的客户。
//
// 写日志失败只记警告，绝不影响发送流程。不记录消息正文。
import { withWriteLock, getSettings } from './storage.js';
import { createLogger } from './logger.js';

const log = createLogger('发送日志');

export const EVENT = Object.freeze({
  NEW_SEND: '新建联发送',
  FOLLOW_SEND: '跟进发送',
  REPLY: '收到回复',
  STATUS: '状态变化',
  INTENT: '意向变化',
  AUTO_REPLY: '自动回复', // 带话术 ID 和当时的合作阶段（stage）
  NUDGE: '阶段提醒发送', // 合作阶段停留提醒，带话术 ID、阶段和第几次（round）
  REPLY_FOLLOW: '回复后跟进发送', // 达人回复过、后来又没动静时的跟进，带话术 ID 和第几次（round）
});

const DAY_PREFIX = 'events:';
const INDEX_KEY = 'events_days';
const CONTACTED_KEY = 'contacted_phones';
export const DEFAULT_RETENTION_DAYS = 180;

const pad = (n) => String(n).padStart(2, '0');

/** 本地日期 YYYY-MM-DD。 */
export function dayKey(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 从 from 到 to（含）的每一天。 */
export function daysBetween(from, to) {
  const out = [];
  const [y, m, d] = from.split('-').map(Number);
  const cur = new Date(y, m - 1, d);
  for (let i = 0; i < 3700; i += 1) {
    const k = dayKey(cur.getTime());
    if (k > to) break;
    out.push(k);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

function compact(ev) {
  const out = {};
  for (const [k, v] of Object.entries(ev)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

/**
 * 写一条事件。options.oncePerDay：同一号码同一天同类型只记一次（收到回复用）。
 * 返回是否写入。不会抛错。
 */
export async function logEvent(event, { oncePerDay = false } = {}) {
  try {
    const at = Number.isFinite(event.at) ? event.at : Date.now();
    const ev = compact({ ...event, at, phone: String(event.phone || '') });
    if (!ev.type) return false;
    const day = dayKey(at);
    const key = DAY_PREFIX + day;
    const isSend = ev.type === EVENT.NEW_SEND || ev.type === EVENT.FOLLOW_SEND;
    return await withWriteLock(async () => {
      const got = await chrome.storage.local.get([key, INDEX_KEY, ...(isSend ? [CONTACTED_KEY] : [])]);
      const list = got[key] || [];
      // 同一天同一号码只记一次（是否插件联系过的也要相同：先主动来消息、后被联系又回复，两条都要留）
      if (oncePerDay && list.some((e) => e.type === ev.type && e.phone === ev.phone && Boolean(e.contacted) === Boolean(ev.contacted))) return false;
      const patch = { [key]: [...list, ev] };
      const days = got[INDEX_KEY] || [];
      if (!days.includes(day)) patch[INDEX_KEY] = [...days, day].sort();
      if (isSend && ev.phone) {
        const contacted = got[CONTACTED_KEY] || {};
        if (!contacted[ev.phone] || contacted[ev.phone] > at) patch[CONTACTED_KEY] = { ...contacted, [ev.phone]: at };
      }
      await chrome.storage.local.set(patch);
      return true;
    });
  } catch (err) {
    log.warn('写入发送日志失败', err?.message || String(err));
    return false;
  }
}

/** 插件第一次联系这个号码的时间（毫秒）；没联系过返回 0。 */
export async function firstContactAt(phone) {
  const got = await chrome.storage.local.get(CONTACTED_KEY);
  return Number(got[CONTACTED_KEY]?.[phone]) || 0;
}

/** 读取 from~to（含，YYYY-MM-DD）的全部事件，按时间排序。 */
export async function listEvents(from, to) {
  const got = await chrome.storage.local.get(INDEX_KEY);
  const days = (got[INDEX_KEY] || []).filter((d) => d >= from && d <= to);
  if (!days.length) return [];
  const data = await chrome.storage.local.get(days.map((d) => DAY_PREFIX + d));
  return days.flatMap((d) => data[DAY_PREFIX + d] || []).sort((a, b) => a.at - b.at);
}

/** 删除超过保留天数的日志，返回删除的天数。 */
export async function pruneEvents(retentionDays) {
  const keep = Math.max(1, Math.floor(Number(retentionDays) || DEFAULT_RETENTION_DAYS));
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - (keep - 1));
  const oldest = dayKey(cutoff.getTime());
  return withWriteLock(async () => {
    const days = (await chrome.storage.local.get(INDEX_KEY))[INDEX_KEY] || [];
    const drop = days.filter((d) => d < oldest);
    if (!drop.length) return 0;
    await chrome.storage.local.remove(drop.map((d) => DAY_PREFIX + d));
    await chrome.storage.local.set({ [INDEX_KEY]: days.filter((d) => d >= oldest) });
    return drop.length;
  });
}

/** 按设置的保留天数清理（后台每天调用一次）。 */
export async function pruneBySettings() {
  const settings = await getSettings();
  const n = await pruneEvents(settings.eventRetentionDays);
  if (n) log.info(`已清理 ${n} 天前的发送日志（保留 ${settings.eventRetentionDays} 天）`);
  return n;
}

// ---------- 报表 ----------

export const REPORT_COLUMNS = Object.freeze(['日期', '新建联数', '跟进数', '被联系人数', '收到回复数', '回复率', '新增高意向数', '新增成交数']);

const rate = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '—');

/**
 * 按天统计：
 * - 新建联数 / 跟进数：当天发送的条数；被联系人数：当天收到插件消息（新建联或跟进）的客户数，按号码去重。
 * - 收到回复数：当天回复的客户数（按号码去重），只算插件联系过的客户（事件里 contacted 为真），客户主动发来的不算。
 * - 回复率 = 收到回复数 ÷ 被联系人数（被联系人数为 0 时显示「—」）。
 * - 新增高意向数 / 新增成交数：当天意向被改成「高」/ 阶段被改成「已成交」的客户数（去重；以当天最后一次修改为准，改成「高」又改回去的不算）。
 *   统计哪个值可以在设置里改（options.highIntent / options.dealStage，空 = 不统计，显示 0）。
 * 合计行：条数相加；人数在整个范围内按号码去重（同一客户两天都回复只算 1 人），回复率用去重后的人数计算。
 */
export function buildReport(events, from, to, { highIntent = '高', dealStage = '已成交' } = {}) {
  // intent / stage：号码 → 这段时间里最后一次改成的值（改成「高」又改回「中」的不算新增）
  const make = () => ({ newCount: 0, followCount: 0, contacted: new Set(), replied: new Set(), intent: new Map(), stage: new Map() });
  const byDay = new Map(daysBetween(from, to).map((d) => [d, make()]));
  const total = make();
  const sorted = [...events].sort((a, b) => a.at - b.at);
  for (const ev of sorted) {
    const day = dayKey(ev.at);
    const row = byDay.get(day);
    if (!row) continue;
    for (const r of [row, total]) {
      if (ev.type === EVENT.NEW_SEND) {
        r.newCount += 1;
        r.contacted.add(ev.phone);
      } else if (ev.type === EVENT.FOLLOW_SEND) {
        r.followCount += 1;
        r.contacted.add(ev.phone);
      } else if (ev.type === EVENT.REPLY && ev.contacted) {
        r.replied.add(ev.phone);
      } else if (ev.type === EVENT.INTENT && ev.field === '意向') {
        r.intent.set(ev.phone, ev.to);
      } else if (ev.type === EVENT.INTENT && ev.field === '阶段') {
        r.stage.set(ev.phone, ev.to);
      }
    }
  }
  const countTo = (map, value) => (value ? [...map.values()].filter((v) => v === value).length : 0);
  const out = (day, r) => ({
    日期: day,
    新建联数: r.newCount,
    跟进数: r.followCount,
    被联系人数: r.contacted.size,
    收到回复数: r.replied.size,
    回复率: rate(r.replied.size, r.contacted.size),
    新增高意向数: countTo(r.intent, highIntent),
    新增成交数: countTo(r.stage, dealStage),
  });
  return { rows: [...byDay].map(([day, r]) => out(day, r)), total: out('合计', total) };
}

// ---------- 话术效果 ----------

/** 发送少于这个次数的话术，回复率只作参考。 */
export const MIN_SAMPLE = 30;

/**
 * 话术效果统计，按「话术 ID + 轮次」分开：
 * - 发送次数：这条话术在这一轮发出的次数（发送日志里的新建联 / 跟进发送）。
 * - 回复归属：客户的一条回复，算在「回复之前插件发给他的最后一条话术」头上；同一客户对同一条话术只算一次。
 *   回复之前插件没发过任何消息的（客户主动发来的）不算。
 * - 平均回复用时：从那次发送到客户（第一次）回复的时间。
 * events 要包含统计范围内的全部发送和之后的回复；范围开始之前发的消息，不会被算进去（它们的回复也不算）。
 * 返回 Map：`${templateId}|${round}` → { templateId, round, sends, replies, totalReplyMs }。话术 ID 为空（对不上）记为「?」。
 */
export function templateStats(events) {
  const stats = new Map();
  const lastSend = new Map(); // 号码 → 最近一次发送事件
  const counted = new Set(); // `${号码}|${话术ID}`：同一客户对同一条话术只算一次回复
  const entry = (id, round) => {
    const key = `${id}|${round}`;
    if (!stats.has(key)) stats.set(key, { templateId: id, round, sends: 0, replies: 0, totalReplyMs: 0 });
    return stats.get(key);
  };
  for (const ev of [...events].sort((a, b) => a.at - b.at)) {
    if (ev.type === EVENT.NEW_SEND || ev.type === EVENT.FOLLOW_SEND) {
      const id = ev.templateId || '?';
      const round = Number(ev.round) || (ev.type === EVENT.NEW_SEND ? 1 : 2);
      entry(id, round).sends += 1;
      lastSend.set(ev.phone, { id, round, at: ev.at });
    } else if (ev.type === EVENT.REPLY) {
      const send = lastSend.get(ev.phone);
      if (!send) continue;
      const key = `${ev.phone}|${send.id}`;
      if (counted.has(key)) continue;
      counted.add(key);
      const e = entry(send.id, send.round);
      e.replies += 1;
      e.totalReplyMs += Math.max(0, ev.at - send.at);
    }
  }
  return stats;
}

/** 毫秒 → 「35 分钟」「5.2 小时」「2.3 天」。 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  const min = ms / 60_000;
  if (min < 60) return `${Math.max(1, Math.round(min))} 分钟`;
  const hours = min / 60;
  if (hours < 48) return `${hours.toFixed(1)} 小时`;
  return `${(hours / 24).toFixed(1)} 天`;
}

/** 一行统计的显示文字：{ sends, replies, rate, avg, fewSamples }。 */
export function describeStat(s) {
  const sends = s?.sends || 0;
  const replies = s?.replies || 0;
  return {
    sends,
    replies,
    rate: rate(replies, sends),
    rateValue: sends ? replies / sends : -1,
    avg: replies ? formatDuration(s.totalReplyMs / replies) : '—',
    fewSamples: sends < MIN_SAMPLE,
  };
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/events.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  const t = (day, hh = 10) => new Date(`${day}T${pad(hh)}:00:00`).getTime();
  check('日期范围', daysBetween('2026-02-27', '2026-03-02'), ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  const ev = [
    { at: t('2026-03-01'), type: EVENT.NEW_SEND, phone: 'a' },
    { at: t('2026-03-01', 11), type: EVENT.NEW_SEND, phone: 'b' },
    { at: t('2026-03-01', 12), type: EVENT.REPLY, phone: 'a', contacted: true },
    { at: t('2026-03-01', 13), type: EVENT.REPLY, phone: 'x' }, // 客户主动发来，不算
    { at: t('2026-03-01', 14), type: EVENT.INTENT, phone: 'a', field: '意向', from: '未判断', to: '高' },
    { at: t('2026-03-01', 15), type: EVENT.INTENT, phone: 'b', field: '意向', from: '未判断', to: '高' },
    { at: t('2026-03-01', 16), type: EVENT.INTENT, phone: 'b', field: '意向', from: '高', to: '中' }, // 又改回去，不算
    { at: t('2026-03-02'), type: EVENT.FOLLOW_SEND, phone: 'b', round: 2 },
    { at: t('2026-03-02', 11), type: EVENT.REPLY, phone: 'b', contacted: true },
    { at: t('2026-03-02', 12), type: EVENT.REPLY, phone: 'a', contacted: true },
    { at: t('2026-03-02', 13), type: EVENT.INTENT, phone: 'a', field: '阶段', from: '', to: '已成交' },
    { at: t('2026-03-05'), type: EVENT.NEW_SEND, phone: 'z' }, // 范围外
  ];
  const r = buildReport(ev, '2026-03-01', '2026-03-03');
  check('每天一行', r.rows.map((x) => x.日期), ['2026-03-01', '2026-03-02', '2026-03-03']);
  check('第 1 天', r.rows[0], { 日期: '2026-03-01', 新建联数: 2, 跟进数: 0, 被联系人数: 2, 收到回复数: 1, 回复率: '50.0%', 新增高意向数: 1, 新增成交数: 0 });
  check('第 2 天（回复数可大于当天被联系人数）', r.rows[1], { 日期: '2026-03-02', 新建联数: 0, 跟进数: 1, 被联系人数: 1, 收到回复数: 2, 回复率: '200.0%', 新增高意向数: 0, 新增成交数: 1 });
  check('没有数据的一天', r.rows[2].回复率, '—');
  check('合计（人数去重）', r.total, { 日期: '合计', 新建联数: 2, 跟进数: 1, 被联系人数: 2, 收到回复数: 2, 回复率: '100.0%', 新增高意向数: 1, 新增成交数: 1 });
  // 话术效果
  const H = 3_600_000;
  const base = t('2026-04-01', 9);
  const send = (at, phone, templateId, round = 1) => ({ at, type: round > 1 ? EVENT.FOLLOW_SEND : EVENT.NEW_SEND, phone, templateId, round });
  const reply = (at, phone) => ({ at, type: EVENT.REPLY, phone, contacted: true });
  const st = templateStats([
    send(base, 'a', 'T1'),
    send(base, 'b', 'T1'),
    send(base, 'c', 'T2'),
    reply(base + 2 * H, 'a'), // a 回复 T1，用时 2 小时
    reply(base + 30 * H, 'a'), // a 第二天又回复：同一条话术只算一次
    send(base + 48 * H, 'b', 'T3', 2), // b 没回，收到第 2 轮 T3
    reply(base + 52 * H, 'b'), // 算在 T3（第 2 轮）头上，用时 4 小时
    reply(base + H, 'x'), // 插件没联系过：不算
    send(base + 72 * H, 'c', 'T1', 2), // T1 在第 2 轮也用过（本轮话术都用完时的兜底）
  ]);
  const pickStat = (k) => (st.get(k) ? { s: st.get(k).sends, r: st.get(k).replies, ms: st.get(k).totalReplyMs } : null);
  check('回复算在回复之前的最后一条话术头上', [pickStat('T1|1'), pickStat('T2|1'), pickStat('T3|2')], [{ s: 2, r: 1, ms: 2 * H }, { s: 1, r: 0, ms: 0 }, { s: 1, r: 1, ms: 4 * H }]);
  check('同一条话术不同轮次分开统计', pickStat('T1|2'), { s: 1, r: 0, ms: 0 });
  check('显示：回复率、平均用时、样本太少', describeStat(st.get('T1|1')), { sends: 2, replies: 1, rate: '50.0%', rateValue: 0.5, avg: '2.0 小时', fewSamples: true });
  check('用时格式', [formatDuration(20 * 60_000), formatDuration(5 * H), formatDuration(60 * H)], ['20 分钟', '5.0 小时', '2.5 天']);
  // 自定义：高意向是「A 级」，成交是「已签单」
  const custom = buildReport([...ev, { at: t('2026-03-01', 17), type: EVENT.INTENT, phone: 'c', field: '意向', from: '未判断', to: 'A 级' }, { at: t('2026-03-01', 18), type: EVENT.INTENT, phone: 'c', field: '阶段', from: '', to: '已签单' }], '2026-03-01', '2026-03-01', { highIntent: 'A 级', dealStage: '已签单' });
  check('自定义高意向 / 成交的值', [custom.rows[0].新增高意向数, custom.rows[0].新增成交数], [1, 1]);
  const total = 11;
  console.log(`events.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
