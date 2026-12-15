// 一次性修复（v0.18.1，设置页按钮触发，不自动执行）：
// v0.18.0 及以前，wa-js 驱动给新号码发开场白时，WhatsApp 插入的系统提示（加密提示等）被当成了对方回复：
// 记录被写上「最后回复时间」「最后客户消息」、状态改成已回复，之后不再跟进，报表的回复率虚高。
// 这里挑出「最后回复时间」和开场白「发送时间」相差 10 秒以内（12-08 起）的记录，列给我确认；确认后先把旧值和要删的
// 「收到回复」事件存进本机备份（fake_reply_backup，页面同时下载一份），再改回去（shared/followup.js 的 fakeReplyFix），合作阶段不动。
import * as ds from '../datasource/index.js';
import { KEYS, update } from '../shared/storage.js';
import { findFakeReplies, fakeReplyFix, parseDateTime, FAKE_REPLY_WINDOW_MS } from '../shared/followup.js';
import { removeEvents, dayKey, EVENT } from '../shared/events.js';
import { getSettings } from '../shared/storage.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('修复');

const brief = (r) => ({ id: r.id, phone: r.手机号, name: r.客户名 || '', status: r.状态 || '', sentAt: r.发送时间 || '', replyAt: r.最后回复时间 || '', stage: r.合作阶段 || '' });

/** 符合条件的记录（只读）。 */
export async function listFakeReplies() {
  const records = await ds.listAll();
  return { items: findFakeReplies(records).map(brief) };
}

/** 是这条开场白附近的「收到回复」事件吗（10 秒以内）。 */
function isFakeReplyEvent(e, phone, sentAt) {
  return e.type === EVENT.REPLY && e.phone === phone && Math.abs(Number(e.at) - sentAt) <= FAKE_REPLY_WINDOW_MS;
}

/**
 * 修复我勾选的记录（ids）。每条都重新读一遍、再判断一次（期间真的回复了就跳过）。
 * 返回 { fixed, skipped: [{ phone, reason }], events, backup }。
 */
export async function repairFakeReplies({ ids = [] } = {}) {
  const wanted = new Set(ids.map(String));
  if (!wanted.size) throw new Error('没有选中要修复的记录');
  const settings = await getSettings();
  const records = (await ds.listAll()).filter((r) => wanted.has(String(r.id)));
  const still = new Set(findFakeReplies(records).map((r) => r.id));
  const skipped = records.filter((r) => !still.has(r.id)).map((r) => ({ phone: r.手机号, reason: '已经不符合条件（可能后来真的回复了）' }));
  const targets = records.filter((r) => still.has(r.id));
  // 先备份：旧值 + 要删的事件
  const plans = targets.map((r) => ({ record: r, sentAt: parseDateTime(r.发送时间), fields: fakeReplyFix(r, settings) }));
  const days = plans.flatMap((p) => [dayKey(p.sentAt - 86_400_000), dayKey(p.sentAt), dayKey(p.sentAt + 86_400_000)]);
  const removed = await removeEvents(days, (e) => plans.some((p) => isFakeReplyEvent(e, p.record.手机号, p.sentAt)));
  const backup = {
    at: Date.now(),
    version: '0.18.1',
    records: plans.map((p) => ({ id: p.record.id, phone: p.record.手机号, name: p.record.客户名 || '', old: Object.fromEntries(Object.keys(p.fields).map((k) => [k, p.record[k] ?? ''])), next: p.fields })),
    events: removed,
  };
  await update(KEYS.FAKE_REPLY_BACKUP, null, (cur) => ({ value: { at: backup.at, runs: [...(cur?.runs || []), backup] } }));
  let fixed = 0;
  for (const p of plans) {
    try {
      await ds.updateRecord(p.record.id, p.fields);
      fixed += 1;
      log.step('修复：系统提示被当成回复', { phone: p.record.手机号, result: `${p.record.状态 || '空'} → ${p.fields.状态}` });
    } catch (err) {
      skipped.push({ phone: p.record.手机号, reason: err.message });
    }
  }
  log.step('修复完成', { result: `改回 ${fixed} 条，跳过 ${skipped.length} 条，删掉「收到回复」事件 ${removed.length} 条` });
  return { fixed, skipped, events: removed.length, backup };
}
