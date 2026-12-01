// 发送节奏：用 chrome.alarms 安排下一条（service worker 会被回收，不能依赖长时间的 setTimeout）。
// 本文件只负责「什么时候」：计算间隔、批间休息、时间段，并设置/清除闹钟；「做什么」由 queue.js 决定。

export const ALARM_NEXT = 'wa-outreach:next';
export const ALARM_WATCHDOG = 'wa-outreach:watchdog';

// 很短的等待（例如失败后 5 秒）额外用 setTimeout 触发，闹钟作为兜底；处理函数必须可重复调用。
const SHORT_DELAY_MS = 25_000;
const JITTER = 0.2; // ±20%

/** 在 at（时间戳）安排下一条。shortFire：等待较短时用 setTimeout 立即触发的回调。 */
export async function scheduleNext(at, shortFire) {
  await chrome.alarms.create(ALARM_NEXT, { when: Math.max(at, Date.now() + 1000) });
  const delay = at - Date.now();
  if (shortFire && delay < SHORT_DELAY_MS) setTimeout(shortFire, Math.max(0, delay));
}

/** 通用：在 at 设置名为 name 的闹钟；等待较短时额外用 setTimeout 触发 shortFire（处理函数必须可重复调用）。 */
export async function scheduleAlarm(name, at, shortFire) {
  await chrome.alarms.create(name, { when: Math.max(at, Date.now() + 1000) });
  const delay = at - Date.now();
  if (shortFire && delay < SHORT_DELAY_MS) setTimeout(shortFire, Math.max(0, delay));
}

export function cancelNext() {
  return chrome.alarms.clear(ALARM_NEXT);
}

/** 看门狗：一段时间内页面没有回报时由队列处理（例如标签页卡死）。 */
export function setWatchdog(ms) {
  return chrome.alarms.create(ALARM_WATCHDOG, { when: Date.now() + ms });
}

export function clearWatchdog() {
  return chrome.alarms.clear(ALARM_WATCHDOG);
}

// ---------- 纯计算（可在 Node 里自测） ----------

function uniform(a, b, random) {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return lo + (hi - lo) * random();
}

/** 每条间隔（毫秒）：在 [最小, 最大] 秒内随机，再加 ±20% 抖动。 */
export function randomInterval(settings, random = Math.random) {
  const base = uniform(Number(settings.intervalMinSec), Number(settings.intervalMaxSec), random);
  const jitter = base * uniform(-JITTER, JITTER, random);
  return Math.max(1000, Math.round((base + jitter) * 1000));
}

/** 批间休息（毫秒）：在 [最小, 最大] 分钟内随机。 */
export function randomBatchRest(settings, random = Math.random) {
  return Math.round(uniform(Number(settings.batchRestMinMin), Number(settings.batchRestMaxMin), random) * 60_000);
}

/** 'HH:MM' → 当天的分钟数；格式不对返回 null。 */
export function parseHM(text) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

/**
 * 是否在允许发送的时间段内；不在时给出下一次开始时间。
 * 支持跨午夜（例如 22:00–02:00）；开始等于结束表示全天。
 */
export function checkWindow(settings, now = new Date()) {
  const start = parseHM(settings.windowStart);
  const end = parseHM(settings.windowEnd);
  if (start === null || end === null || start === end) return { inside: true, nextStart: null };
  const m = now.getHours() * 60 + now.getMinutes();
  const inside = start < end ? m >= start && m < end : m >= start || m < end;
  if (inside) return { inside: true, nextStart: null };
  const next = new Date(now);
  next.setHours(Math.floor(start / 60), start % 60, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return { inside: false, nextStart: next };
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./background/scheduler.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const s = { intervalMinSec: 45, intervalMaxSec: 90, batchRestMinMin: 10, batchRestMaxMin: 20, windowStart: '09:00', windowEnd: '20:00' };
  check('间隔下限（含 -20%）', randomInterval(s, () => 0) === 36_000, randomInterval(s, () => 0));
  check('间隔上限（含 +20%）', randomInterval(s, () => 0.999999) === 108_000, randomInterval(s, () => 0.999999));
  let min = Infinity;
  let max = 0;
  for (let i = 0; i < 2000; i++) {
    const v = randomInterval(s);
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  check('间隔随机范围', min >= 36_000 && max <= 108_000 && max - min > 40_000, { min, max });
  check('批间休息', randomBatchRest(s, () => 0) === 600_000 && Math.abs(randomBatchRest(s, () => 0.999999) - 1_200_000) < 1000);
  const at = (h, m) => new Date(2026, 10, 30, h, m);
  check('时间段内', checkWindow(s, at(9, 0)).inside && checkWindow(s, at(19, 59)).inside);
  const early = checkWindow(s, at(7, 30));
  check('早于时间段 → 今天 9 点', !early.inside && early.nextStart.getDate() === 30 && early.nextStart.getHours() === 9);
  const late = checkWindow(s, at(20, 0));
  check('晚于时间段 → 明天 9 点', !late.inside && late.nextStart.getDate() === 1 && late.nextStart.getHours() === 9);
  const night = { windowStart: '22:00', windowEnd: '02:00' };
  check('跨午夜', checkWindow(night, at(23, 0)).inside && checkWindow(night, at(1, 0)).inside && !checkWindow(night, at(12, 0)).inside);
  check('全天', checkWindow({ windowStart: '00:00', windowEnd: '00:00' }, at(3, 0)).inside);
  check('格式解析', parseHM('9:05') === 545 && parseHM('25:00') === null && parseHM('abc') === null);
  const total = 10;
  console.log(`scheduler.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
