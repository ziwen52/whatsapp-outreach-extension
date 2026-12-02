// 日志：同时输出到控制台，并持久化到 chrome.storage.local 的 logs 键（保留最近 2000 条），可导出为 txt。
//
// 每条：{ t: 时间, level: 'info'|'warn'|'error', scope: 模块, phone: 号码后四位, action: 动作, result: 结果 }
// - 号码只保留后四位（****1234）；文字里出现的长串数字也会自动打码。
// - 不记录消息正文、开场白、话术内容，也不记录任何凭证。
// - error 级别同时写入 last_alert 键，侧边栏会醒目提示，保证不会静默失败。
// - 只在扩展自己的页面和 service worker 里使用（写入通过 storage.js 的锁串行）；
//   WhatsApp 页面的内容脚本把日志用消息 log:add 交给后台写入。
import { KEYS, update, get, set } from './storage.js';

export const MAX_LOG_ENTRIES = 2000;
const FLUSH_DELAY_MS = 300;
const LEVEL_TEXT = { info: '信息', warn: '警告', error: '错误' };

let buffer = [];
let flushTimer = null;

function pad(n) {
  return String(n).padStart(2, '0');
}
export function formatTime(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 号码只保留后四位。 */
export function maskPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits ? `****${digits.slice(-4)}` : '';
}

/** 文字里可能是号码的数字（连续 7 位以上，或以 + 开头）只保留后四位，并限制长度。日期时间不受影响。 */
export function sanitize(text) {
  return String(text ?? '')
    .replace(/\+\d[\d\s-]{5,}\d|\d{7,}/g, (m) => maskPhone(m))
    .slice(0, 1500);
}

function describe(value) {
  if (value == null) return '';
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === 'object') {
    if (typeof value.message === 'string') return value.message;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function scheduleFlush(immediate) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flush().catch((err) => console.warn('[建联助手:日志] 写入失败', err));
  }, immediate ? 0 : FLUSH_DELAY_MS);
}

/** 把缓冲区里的日志写入存储（可重复调用）。 */
export async function flush() {
  if (!buffer.length) return;
  const entries = buffer;
  buffer = [];
  await update(KEYS.LOGS, [], (list) => ({ value: list.concat(entries).slice(-MAX_LOG_ENTRIES), result: null }));
  const errors = entries.filter((e) => e.level === 'error');
  if (errors.length) {
    const last = errors[errors.length - 1];
    await update(KEYS.ALERT, null, (prev) => ({
      value: { at: last.t, scope: last.scope, message: `${last.action}${last.result ? `：${last.result}` : ''}`, count: (prev?.count || 0) + errors.length },
      result: null,
    }));
  }
}

/** 追加日志条目（已整理好的格式；后台接收内容脚本的日志时也用它）。 */
export function appendEntries(entries) {
  for (const e of entries) {
    buffer.push({
      t: e.t || formatTime(),
      level: LEVEL_TEXT[e.level] ? e.level : 'info',
      scope: sanitize(e.scope).slice(0, 30),
      phone: e.phone ? maskPhone(e.phone) : '',
      action: sanitize(e.action).slice(0, 120),
      result: sanitize(e.result),
    });
  }
  scheduleFlush(entries.some((e) => e.level === 'error'));
}

/**
 * 创建带模块名的日志器。
 * - info / warn / error(动作, ...细节)：输出到控制台并持久化；debug 只输出到控制台。
 * - step(动作, { phone, result, level })：记录一步操作（号码自动只保留后四位）。
 */
export function createLogger(scope) {
  const prefix = `[建联助手:${scope}]`;
  const record = (level, args) => {
    const [first, ...rest] = args;
    const action = typeof first === 'string' ? first : describe(first);
    const result = (typeof first === 'string' ? rest : args.slice(1)).map(describe).filter(Boolean).join(' ');
    appendEntries([{ level, scope, action, result }]);
  };
  return {
    debug: (...args) => console.debug(prefix, ...args),
    info: (...args) => {
      console.info(prefix, ...args);
      record('info', args);
    },
    warn: (...args) => {
      console.warn(prefix, ...args);
      record('warn', args);
    },
    error: (...args) => {
      console.error(prefix, ...args);
      record('error', args);
    },
    step: (action, { phone = '', result = '', level = 'info' } = {}) => {
      (level === 'error' ? console.error : level === 'warn' ? console.warn : console.info)(prefix, action, maskPhone(phone), result);
      appendEntries([{ level, scope, phone, action, result: describe(result) }]);
    },
  };
}

/** 捕获本环境（页面或 service worker）里所有未捕获的异常和未处理的 Promise 错误，写入日志。 */
export function installGlobalErrorHandlers(scope) {
  const log = createLogger(scope);
  self.addEventListener('error', (event) => {
    log.error('未捕获的异常', event.error || event.message || '未知错误');
  });
  self.addEventListener('unhandledrejection', (event) => {
    log.error('未处理的异步错误', event.reason || '未知错误');
  });
  return log;
}

// ---------- 读取 / 导出 / 清空 ----------

export async function getLogs() {
  await flush();
  return get(KEYS.LOGS, []);
}

export function formatLogs(entries) {
  const header = `WhatsApp 建联助手 日志（导出时间 ${formatTime()}，共 ${entries.length} 条）\n号码只保留后四位，不含消息内容。\n\n`;
  return (
    header +
    entries
      .map((e) => `${e.t}  [${LEVEL_TEXT[e.level] || e.level}] [${e.scope}]${e.phone ? ` ${e.phone}` : ''}  ${e.action}${e.result ? ` → ${e.result}` : ''}`)
      .join('\r\n') +
    '\r\n'
  );
}

export async function clearLogs() {
  buffer = [];
  await set(KEYS.LOGS, []);
}

export async function getAlert() {
  return get(KEYS.ALERT, null);
}

export async function clearAlert() {
  await set(KEYS.ALERT, null);
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/logger.js').then(m => m.runSelfTests())"
export async function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  check('号码只留后四位', maskPhone('+86 138-0013-8000') === '****8000' && maskPhone('') === '');
  check('文字里的号码打码', sanitize('号码 8613800138000 未注册') === '号码 ****8000 未注册');
  check('带 + 的号码打码', sanitize('发给 +1 415 555 2671 失败') === '发给 ****2671 失败');
  check('日期时间不受影响', sanitize('将在 2026-12-02 09:00:00 继续，第 3 行') === '将在 2026-12-02 09:00:00 继续，第 3 行');
  check('长度限制', sanitize('a'.repeat(3000)).length === 1500);
  const text = formatLogs([{ t: '2026-12-01 10:00:00', level: 'error', scope: '队列', phone: '****8000', action: '发送失败', result: '页面超时' }]);
  check('导出格式', text.includes('2026-12-01 10:00:00  [错误] [队列] ****8000  发送失败 → 页面超时'), text);

  // 用内存里的假存储测试写入、2000 条上限和错误提示
  const hadChrome = 'chrome' in globalThis;
  const saved = globalThis.chrome;
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(k) { return k in store ? { [k]: store[k] } : {}; },
        async set(o) { Object.assign(store, JSON.parse(JSON.stringify(o))); },
      },
    },
  };
  try {
    const log = createLogger('自测');
    const origInfo = console.info;
    console.info = () => {};
    for (let i = 0; i < MAX_LOG_ENTRIES + 5; i++) log.step('动作', { phone: '8613800138000', result: `第 ${i} 条` });
    console.info = origInfo;
    await flush();
    let logs = store[KEYS.LOGS] || [];
    check('最多保留 2000 条', logs.length === MAX_LOG_ENTRIES && logs[0].result === '第 5 条', logs.length);
    check('写入的号码只留后四位', logs.every((e) => e.phone === '****8000'));
    const origError = console.error;
    console.error = () => {};
    log.error('出错了', new Error('号码 8613800138000 超时'));
    console.error = origError;
    await flush();
    const alert = store[KEYS.ALERT];
    check('错误写入提示', alert && alert.message === '出错了：号码 ****8000 超时', alert);
  } finally {
    if (hadChrome) globalThis.chrome = saved;
    else delete globalThis.chrome;
  }
  const total = 10;
  console.log(`logger.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
