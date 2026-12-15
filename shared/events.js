// 发送日志（事件）：每次发送、收到回复、状态和阶段变化都记一条，报表从这里算。
//
// 存储：chrome.storage.local，按天分键 events:YYYY-MM-DD（数组），另有 events_days 记录有哪些天。
//   每次写入只改当天那一个键，数据再多也不会整体重写；超过保留天数（设置 eventRetentionDays，默认 180）的天整天删除。
// 事件：{ at（毫秒）, type, phone, round, templateId, driver, field, from, to, contacted, by, reason, waitMs, gate, result }，没有的字段不存。
//   type：新建联发送 / 跟进发送 / 收到回复 / 状态变化 / 阶段变化（field 是「意向」「阶段」或「合作阶段」；v0.14.0 之前叫「意向变化」）
//   合作阶段变化带 by（me / ai / rule）、reason（原因）、waitMs（离开关卡时在关卡里等了多久）；
//   审核（gate 关卡、result 结果、reason）、建档（主动联系的号码）、标记骗子（v0.15.0）。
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
  STAGE: '阶段变化', // field：阶段 / 合作阶段
  AUTO_REPLY: '自动回复', // v0.16 的 AI 回复会用；带话术 ID 和当时的合作阶段（stage）
  REVIEW: '审核', // 「待我审核」里的操作：gate 关卡、result 结果（通过 / 不通过 / 退回 / 重录 / 骗子 / 已确认 / 没收到）、reason
  CREATED: '建档', // 主动联系的号码自动建档
  SCAM: '标记骗子', // 合作阶段改成「骗子」，号码进黑名单
  AI_DRAFT: 'AI 草稿', // v0.17.0：result 生成 / 原样发送 / 编辑后发送 / 只应用建议 / 作废 / 转人工（shared/ai-drafts.js 的 DRAFT_EVENT），不记消息内容
});
/** v0.14.0 之前阶段变化记成「意向变化」（报表照样认）。 */
const LEGACY_STAGE = '意向变化';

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
/**
 * 删掉符合条件的事件（v0.18.1 一次性修复用），只看 days（'YYYY-MM-DD'）这几天。返回删掉的事件（备份用）。
 */
export async function removeEvents(days, match) {
  const keys = [...new Set(days)].map((d) => DAY_PREFIX + d);
  if (!keys.length) return [];
  return withWriteLock(async () => {
    const got = await chrome.storage.local.get(keys);
    const removed = [];
    const patch = {};
    for (const k of keys) {
      const list = got[k];
      if (!Array.isArray(list)) continue;
      const keep = list.filter((e) => !(match(e) && removed.push(e)));
      if (keep.length !== list.length) patch[k] = keep;
    }
    if (Object.keys(patch).length) await chrome.storage.local.set(patch);
    return removed;
  });
}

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

export const REPORT_COLUMNS = Object.freeze(['日期', '新建联数', '跟进数', '被联系人数', '收到回复数', '回复率', '新增成交数']);

const rate = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '—');

/**
 * 按天统计：
 * - 新建联数 / 跟进数：当天发送的条数；被联系人数：当天收到插件消息（新建联或跟进）的客户数，按号码去重。
 * - 收到回复数：当天回复的客户数（按号码去重），只算插件联系过的客户（事件里 contacted 为真），客户主动发来的不算。
 * - 回复率 = 收到回复数 ÷ 被联系人数（被联系人数为 0 时显示「—」）。
 * - 新增成交数：当天「阶段」被改成「已成交」的客户数（去重；以当天最后一次修改为准，改成又改回去的不算）。
 * 合计行：条数相加；人数在整个范围内按号码去重（同一客户两天都回复只算 1 人），回复率用去重后的人数计算。
 */
export function buildReport(events, from, to, { dealStage = '已成交' } = {}) {
  // stage：号码 → 这段时间里最后一次改成的值（改成又改回去的不算新增）
  const make = () => ({ newCount: 0, followCount: 0, contacted: new Set(), replied: new Set(), stage: new Map() });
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
      } else if ((ev.type === EVENT.STAGE || ev.type === LEGACY_STAGE) && ev.field === '阶段') {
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
    新增成交数: countTo(r.stage, dealStage),
  });
  return { rows: [...byDay].map(([day, r]) => out(day, r)), total: out('合计', total) };
}

/**
 * 关卡审核统计（报表「待我审核」部分）：这段时间里每个关卡审完了几个（合作阶段从关卡改走、带 waitMs 的事件），平均等了多久。
 * gates：关卡名列表（v0.18.0 起没有关卡阶段，报表改用 reviewStats；保留给旧数据）。返回 { 关卡: { done, avgWaitMs } }，avgWaitMs 没有数据时为 null。
 * 正在等的个数要看当前数据表，不在这里算（sidepanel/report.js）。
 */
export function gateStats(events, from, to, gates) {
  const days = new Set(daysBetween(from, to));
  const out = Object.fromEntries(gates.map((g) => [g, { done: 0, totalWait: 0, waits: 0 }]));
  for (const ev of events) {
    if (ev.type !== EVENT.STAGE || ev.field !== '合作阶段' || !out[ev.from] || !days.has(dayKey(ev.at))) continue;
    out[ev.from].done += 1;
    if (Number.isFinite(ev.waitMs)) {
      out[ev.from].totalWait += ev.waitMs;
      out[ev.from].waits += 1;
    }
  }
  return Object.fromEntries(Object.entries(out).map(([g, x]) => [g, { done: x.done, avgWaitMs: x.waits ? Math.round(x.totalWait / x.waits) : null }]));
}

/** v0.18.0 以前的审核关卡阶段 → 现在的审核列（报表把旧事件也算进对应的资料）。 */
const OLD_GATE_COLUMN = Object.freeze({ 资料待审核: '主页审核', 视频待审核: '视频审核', 报名待确认: '报名审核' });

/**
 * 三项资料的审核统计（v0.18.0，报表「待我审核」）：这段时间每一项审完了几个（审核列从「待审核」改走的事件，
 * 和 v0.18 以前从对应关卡改走的合作阶段事件），平均等了多久。columns：['主页审核', '视频审核', '报名审核']。
 * 返回 { 列名: { done, avgWaitMs } }。正在等的个数看当前数据表（sidepanel/report.js）。
 */
export function reviewStats(events, from, to, columns) {
  const days = new Set(daysBetween(from, to));
  const out = Object.fromEntries(columns.map((c) => [c, { done: 0, totalWait: 0, waits: 0 }]));
  for (const ev of events) {
    if (ev.type !== EVENT.STAGE || !days.has(dayKey(ev.at))) continue;
    let col = '';
    if (out[ev.field] && ev.from === '待审核') col = ev.field;
    else if (ev.field === '合作阶段' && out[OLD_GATE_COLUMN[ev.from]]) col = OLD_GATE_COLUMN[ev.from];
    if (!col) continue;
    out[col].done += 1;
    if (Number.isFinite(ev.waitMs)) {
      out[col].totalWait += ev.waitMs;
      out[col].waits += 1;
    }
  }
  return Object.fromEntries(Object.entries(out).map(([c, x]) => [c, { done: x.done, avgWaitMs: x.waits ? Math.round(x.totalWait / x.waits) : null }]));
}

export function runSelfTests() {
  const failures = [];
  let total = 0;
  const check = (name, got, want) => {
    total += 1;
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  const t = (day, hh = 10) => new Date(`${day}T${pad(hh)}:00:00`).getTime();
  check('日期范围', daysBetween('2026-02-27', '2026-03-02'), ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  const ev = [
    { at: t('2026-03-01'), type: EVENT.NEW_SEND, phone: 'a' },
    { at: t('2026-03-01', 11), type: EVENT.NEW_SEND, phone: 'b' },
    { at: t('2026-03-01', 12), type: EVENT.REPLY, phone: 'a', contacted: true },
    { at: t('2026-03-01', 13), type: EVENT.REPLY, phone: 'x' }, // 客户主动发来，不算
    { at: t('2026-03-01', 14), type: LEGACY_STAGE, phone: 'a', field: '意向', from: '未判断', to: '高' }, // 旧版的意向事件：忽略
    { at: t('2026-03-02'), type: EVENT.FOLLOW_SEND, phone: 'b', round: 2 },
    { at: t('2026-03-02', 11), type: EVENT.REPLY, phone: 'b', contacted: true },
    { at: t('2026-03-02', 12), type: EVENT.REPLY, phone: 'a', contacted: true },
    { at: t('2026-03-02', 13), type: LEGACY_STAGE, phone: 'a', field: '阶段', from: '', to: '已成交' },
    { at: t('2026-03-05'), type: EVENT.NEW_SEND, phone: 'z' }, // 范围外
  ];
  const r = buildReport(ev, '2026-03-01', '2026-03-03');
  check('每天一行', r.rows.map((x) => x.日期), ['2026-03-01', '2026-03-02', '2026-03-03']);
  check('第 1 天', r.rows[0], { 日期: '2026-03-01', 新建联数: 2, 跟进数: 0, 被联系人数: 2, 收到回复数: 1, 回复率: '50.0%', 新增成交数: 0 });
  check('第 2 天（回复数可大于当天被联系人数）', r.rows[1], { 日期: '2026-03-02', 新建联数: 0, 跟进数: 1, 被联系人数: 1, 收到回复数: 2, 回复率: '200.0%', 新增成交数: 1 });
  check('没有数据的一天', r.rows[2].回复率, '—');
  check('合计（人数去重）', r.total, { 日期: '合计', 新建联数: 2, 跟进数: 1, 被联系人数: 2, 收到回复数: 2, 回复率: '100.0%', 新增成交数: 1 });
  check('「阶段变化」也认', buildReport([{ at: t('2026-03-01'), type: EVENT.STAGE, phone: 'q', field: '阶段', to: '已成交' }], '2026-03-01', '2026-03-01').rows[0].新增成交数, 1);
  const g = gateStats(
    [
      { at: t('2026-03-01'), type: EVENT.STAGE, phone: 'a', field: '合作阶段', from: '资料待审核', to: '待验证视频', by: 'me', waitMs: 3_600_000 },
      { at: t('2026-03-02'), type: EVENT.STAGE, phone: 'b', field: '合作阶段', from: '资料待审核', to: '收集资料', by: 'me', waitMs: 7_200_000 },
      { at: t('2026-03-02'), type: EVENT.STAGE, phone: 'c', field: '合作阶段', from: '视频待审核', to: '骗子', by: 'me' }, // 飞书里直接改进关卡的，没有等待时间
      { at: t('2026-03-02'), type: EVENT.STAGE, phone: 'd', field: '合作阶段', from: '收集资料', to: '资料待审核', by: 'rule' }, // 进关卡不算
      { at: t('2026-03-09'), type: EVENT.STAGE, phone: 'e', field: '合作阶段', from: '报名待确认', to: '人工讲解', waitMs: 1 }, // 范围外
    ],
    '2026-03-01',
    '2026-03-03',
    ['资料待审核', '视频待审核', '报名待确认'],
  );
  check('关卡：审完的个数和平均等待', g, { 资料待审核: { done: 2, avgWaitMs: 5_400_000 }, 视频待审核: { done: 1, avgWaitMs: null }, 报名待确认: { done: 0, avgWaitMs: null } });
  const rs = reviewStats(
    [
      { at: t('2026-03-01'), type: EVENT.STAGE, phone: 'a', field: '主页审核', from: '待审核', to: '已通过', by: 'me', waitMs: 1000 },
      { at: t('2026-03-01'), type: EVENT.STAGE, phone: 'b', field: '主页审核', from: '待审核', to: '退回', by: 'me', waitMs: 3000 },
      { at: t('2026-03-01'), type: EVENT.STAGE, phone: 'c', field: '主页审核', from: '未提供', to: '待审核', by: 'rule' }, // 进待审核不算
      { at: t('2026-03-02'), type: EVENT.STAGE, phone: 'd', field: '合作阶段', from: '视频待审核', to: '待填报名', by: 'me', waitMs: 500 }, // 旧事件
      { at: t('2026-03-02'), type: EVENT.STAGE, phone: 'e', field: '报名审核', from: '待审核', to: '已通过' },
    ],
    '2026-03-01',
    '2026-03-03',
    ['主页审核', '视频审核', '报名审核'],
  );
  check('三项资料：审完的个数和平均等待（旧关卡事件也算）', rs, { 主页审核: { done: 2, avgWaitMs: 2000 }, 视频审核: { done: 1, avgWaitMs: 500 }, 报名审核: { done: 1, avgWaitMs: null } });
  console.log(`events.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
