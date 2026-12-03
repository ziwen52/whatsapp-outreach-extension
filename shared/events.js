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
 * 合计行：条数相加；人数在整个范围内按号码去重（同一客户两天都回复只算 1 人），回复率用去重后的人数计算。
 */
export function buildReport(events, from, to) {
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
  const countTo = (map, value) => [...map.values()].filter((v) => v === value).length;
  const out = (day, r) => ({
    日期: day,
    新建联数: r.newCount,
    跟进数: r.followCount,
    被联系人数: r.contacted.size,
    收到回复数: r.replied.size,
    回复率: rate(r.replied.size, r.contacted.size),
    新增高意向数: countTo(r.intent, '高'),
    新增成交数: countTo(r.stage, '已成交'),
  });
  return { rows: [...byDay].map(([day, r]) => out(day, r)), total: out('合计', total) };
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
  const total = 6;
  console.log(`events.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
