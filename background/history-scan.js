// 扫描聊天历史（v0.18.0，规则，不用 AI）和批量任务（批量扫描 / 批量 AI 补判）。
//
// 扫描：用 wa-js 读这个对话最近最多 200 条消息（WhatsApp 网页版本地存的，DOM 驱动读不了），
//   按收到消息时的识别规则（shared/flow.js 的 scanHistory）一条条看对方发来的：
//   亚马逊主页 / TK 账号写空列或替换不如它可信的；找到的链接带消息时间记进 contacts[号码].signals（**不存消息原文**）；
//   合作阶段是已建联 / 收集资料的，主页 / 视频改成待审核（已通过的不改），已建联的改成收集资料（by rule，可撤销），通知我；
//   合作阶段为空的只补链接列，审核和阶段留给 AI 补判。
//   什么时候扫：侧边栏打开一个对话（同一号码 24 小时一次，history_scan 键）、「待我审核」显示资料卡片、AI 补判之前（强制）、数据表批量扫描。
//
// 批量任务（batch_job 键，同一时间只有一个）：数据表里点「扫描聊天历史」「AI 补判」→ 一个一个处理（约 1 秒一个），
//   进度写进 storage（侧边栏 / 数据表显示），可以停止；service worker 被回收后下次启动接着做；全部做完弹一条合并的通知。
//   AI 补判每个号码调用一次 AI（计入每日上限，到上限自动停止）。
import * as ds from '../datasource/index.js';
import { isContacted, normalizeStatus, mapOldStage } from '../datasource/index.js';
import { KEYS, get, set, update, getSettings } from '../shared/storage.js';
import { scanHistory } from '../shared/flow.js';
import { addAction } from '../shared/coop-state.js';
import { getAiState, currentUsage } from '../shared/ai.js';
import { readChat, runInit, initCandidates } from './ai-reply.js';
import { applyMaterials, mergeHistorySignals } from './autoreply.js';
import * as coop from './coop.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('聊天历史');

export const SCAN_LIMIT = 200;
export const SCAN_EVERY_MS = 24 * 3_600_000;
const BATCH_GAP_MS = 1000;
const SCAN_KEEP_DAYS = 30;

// ---------- 扫描一个对话 ----------

/**
 * 扫描一个号码的聊天历史。force：不管 24 小时内扫过没有。notify：找到资料时通知我（批量时关掉，最后合并通知）。
 * 返回 { skipped, labels（改成待审核的资料：['主页', '视频']）, filled（填进去的列）, links（找到的链接数） }。读不到聊天抛错。
 */
export async function scanPhone(phone, { force = false, record = null, notify = true } = {}) {
  const now = Date.now();
  if (!force) {
    const last = (await get(KEYS.HISTORY_SCAN, {}))?.[phone] || 0;
    if (now - last < SCAN_EVERY_MS) return { skipped: true, labels: [], filled: [], links: 0 };
  }
  let rec = record && record.手机号 === phone ? record : (await ds.listAll()).find((r) => r.手机号 === phone) || null;
  if (!rec) return { skipped: true, labels: [], filled: [], links: 0 };
  const settings = await getSettings();
  if (settings.sendDriver !== 'wajs') throw new Error('扫描聊天历史要用 wa-js 驱动（设置里的发送驱动）');
  const messages = await readChat(phone, SCAN_LIMIT);
  await update(KEYS.HISTORY_SCAN, {}, (m) => {
    const next = Object.fromEntries(Object.entries(m || {}).filter(([, t]) => now - t < SCAN_KEEP_DAYS * 86_400_000));
    next[phone] = now;
    return { value: next };
  });
  const r = scanHistory(rec, messages);
  let filled = [];
  if (Object.keys(r.fill).length) {
    try {
      const updated = await ds.updateRecord(rec.id, r.fill);
      const skipped = updated?.skippedColumns || [];
      filled = Object.keys(r.fill).filter((k) => !skipped.includes(k));
      if (filled.length) {
        const wrote = Object.fromEntries(filled.map((k) => [k, r.fill[k]]));
        await addAction({ kind: 'stage', phone, name: rec.客户名 || phone, label: `聊天记录里找到${filled.join('、')}，已填入`, prev: Object.fromEntries(filled.map((k) => [k, rec[k] ?? ''])), next: wrote });
        rec = { ...rec, ...wrote };
      }
    } catch (err) {
      log.warn('写入聊天记录里找到的资料失败', err.message);
    }
  }
  await mergeHistorySignals(phone, { links: r.links, seen: r.seen, values: { amazon: rec.亚马逊主页 || '', tk: rec['TK 账号'] || '' } });
  let labels = [];
  if (mapOldStage(rec.合作阶段) && (Object.keys(r.reviews).length || r.advance)) {
    const res = await applyMaterials(rec, phone, { reviews: r.reviews, advance: r.advance, reason: '聊天记录里找到资料', notify, fromHistory: true });
    labels = res.labels;
  }
  log.step('扫描聊天历史', { phone, result: `${messages.length} 条消息，链接 ${r.links.length} 条${filled.length ? `，填入${filled.join('、')}` : ''}${labels.length ? `，${labels.join('、')}待审核` : ''}` });
  return { skipped: false, labels, filled, links: r.links.length };
}

/** 侧边栏打开对话、显示资料卡片时：24 小时内扫过就跳过；读不到聊天不报错（返回 error）。 */
export async function scanIfDue(phone) {
  try {
    return await scanPhone(phone);
  } catch (err) {
    log.step('扫描聊天历史失败', { phone, result: err.message });
    return { skipped: true, error: err.message };
  }
}

// ---------- 批量任务 ----------

export const BATCH_KIND = Object.freeze({ SCAN: 'scan', INIT: 'init' });
const KIND_LABEL = { scan: '扫描聊天历史', init: 'AI 补判' };

export async function getJob() {
  return (await get(KEYS.BATCH_JOB, null)) || null;
}

/** 数据表里点按钮前：这次会处理几个号码（AI 补判同时给出今天还能调用几次）。 */
export async function estimate(kind) {
  const phones = await candidates(kind);
  const out = { kind, count: phones.length };
  if (kind === BATCH_KIND.INIT) {
    const settings = await getSettings();
    const used = currentUsage((await getAiState()).usage).dayCount || 0;
    out.calls = phones.length;
    out.left = Math.max(0, (Number(settings.aiDailyLimit) || 0) - used);
  }
  return out;
}

async function candidates(kind, only = null) {
  if (kind === BATCH_KIND.INIT) {
    const list = await initCandidates();
    return only ? list.filter((p) => only.includes(p)) : list;
  }
  const records = await ds.listAll();
  const list = records.filter((r) => r.手机号 && isContacted(normalizeStatus(r.状态))).map((r) => r.手机号);
  const uniq = [...new Set(list)];
  return only ? uniq.filter((p) => only.includes(p)) : uniq;
}

/** 开始批量任务。phones：只处理这些号码（数据表里勾选的），不传就是全部符合条件的。 */
export async function startBatch({ kind, phones = null }) {
  if (!KIND_LABEL[kind]) throw new Error('不认识的批量任务');
  const cur = await getJob();
  if (cur?.running) throw new Error(`「${KIND_LABEL[cur.kind]}」还在进行中，先停止或等它做完`);
  const list = await candidates(kind, Array.isArray(phones) && phones.length ? phones : null);
  if (!list.length) throw new Error(kind === BATCH_KIND.INIT ? '没有符合 AI 补判条件的号码（合作阶段为空、已经建联过）' : '没有建联过的号码');
  const job = { id: `b_${Date.now().toString(36)}`, kind, phones: list, done: 0, found: 0, errors: 0, stop: false, running: true, startedAt: Date.now(), finishedAt: 0, note: '' };
  await set(KEYS.BATCH_JOB, job);
  log.step(`开始批量${KIND_LABEL[kind]}`, { result: `${list.length} 个号码` });
  runLoop().catch((err) => log.error('批量任务出错', err));
  return { job };
}

/** 停止：做完手上这一个就停。 */
export async function stopBatch() {
  const job = await update(KEYS.BATCH_JOB, null, (j) => (j?.running ? { value: { ...j, stop: true }, result: j } : { value: j, result: null }));
  if (!job) throw new Error('没有进行中的批量任务');
  return {};
}

/** 关掉做完的任务的进度条。 */
export async function clearBatch() {
  const job = await getJob();
  if (job?.running) throw new Error('任务还在进行中');
  await set(KEYS.BATCH_JOB, null);
  return {};
}

let looping = false;

/** service worker 启动时：有没做完的任务就接着做。 */
export function resumeBatch() {
  return getJob().then((job) => (job?.running ? runLoop() : null));
}

async function runLoop() {
  if (looping) return;
  looping = true;
  try {
    for (;;) {
      const job = await getJob();
      if (!job?.running) return;
      if (job.stop || job.done >= job.phones.length) return await finish(job, job.stop ? '已停止' : '');
      const phone = job.phones[job.done];
      let found = false;
      let error = false;
      let stopNote = '';
      try {
        if (job.kind === BATCH_KIND.SCAN) {
          const r = await scanPhone(phone, { force: true, notify: false });
          found = r.labels.length > 0 || r.filled.length > 0;
        } else {
          const r = await runInit(phone, { notify: false });
          found = Boolean(r.entry);
          if (!r.entry && /上限/.test(r.reason || '')) stopNote = r.reason;
          else if (!r.entry) error = true;
        }
      } catch (err) {
        error = true;
        log.step(`批量${KIND_LABEL[job.kind]}：这个号码失败`, { phone, result: err.message });
        if (/没有打开 WhatsApp/.test(err.message)) stopNote = err.message;
      }
      await update(KEYS.BATCH_JOB, null, (j) => {
        if (!j || j.id !== job.id) return { value: j };
        return { value: { ...j, done: j.done + 1, found: j.found + (found ? 1 : 0), errors: j.errors + (error ? 1 : 0), stop: j.stop || Boolean(stopNote), note: stopNote || j.note } };
      });
      await new Promise((r) => setTimeout(r, BATCH_GAP_MS));
    }
  } finally {
    looping = false;
  }
}

async function finish(job, why) {
  const done = { ...job, running: false, finishedAt: Date.now(), note: job.note || why };
  await set(KEYS.BATCH_JOB, done);
  const label = KIND_LABEL[job.kind];
  const body =
    job.kind === BATCH_KIND.SCAN
      ? `看了 ${job.done} 个对话，${job.found} 个找到了资料${job.errors ? `，${job.errors} 个读不到` : ''}。找到的资料在侧边栏「待办」→「待我审核」。`
      : `补判了 ${job.found} 个${job.errors ? `，${job.errors} 个没成功` : ''}。在侧边栏「待办」→「阶段补判」里确认。`;
  await coop.notify(`batch:${job.id}`, `${label}${done.note ? `（${done.note}）` : '做完了'}`, body, { important: true });
  log.step(`批量${label}结束`, { result: `${job.done}/${job.phones.length}，找到 ${job.found}，失败 ${job.errors}${done.note ? `，${done.note}` : ''}` });
}
