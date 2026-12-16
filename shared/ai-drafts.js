// AI 草稿（v0.17.0，草稿确认模式）的纯规则：草稿长什么样、AI 的建议、什么时候作废、应用建议要改哪些列、回访提醒、AI 日志的结果。
// 不访问存储、不联网，后台（background/ai-reply.js）和侧边栏（sidepanel/drafts.js）都用这里的函数。有自测。
//
// 草稿存在 ai_drafts 键：{ [号码]: 草稿 }，每个号码最多一份（新的替换旧的）。两种：
//   kind 'reply'   —— AI 写好的回复（已替换占位符）+ 图片 + 建议，等我在侧边栏确认发送；
//   kind 'handoff' —— AI 判断要我处理（或校验没通过），只显示一条「需要你处理」，可以关掉。
// status：ready 等我处理 / stale 对方又发来消息，等重新生成 / sending 发送中 / failed 发送失败（可以重试）
//         / unconfirmed 页面没回报结果、可能已发出（不自动重发，等我核对）。
import { COOP, stageInfo, REVIEW, REVIEW_COL, WANTED_COL } from '../datasource/schema.js';

export const DRAFT_KIND = Object.freeze({ REPLY: 'reply', HANDOFF: 'handoff' });
export const DRAFT_STATUS = Object.freeze({ READY: 'ready', STALE: 'stale', SENDING: 'sending', FAILED: 'failed', UNCONFIRMED: 'unconfirmed' });
export const DRAFT_OLD_MS = 24 * 3_600_000; // 超过 24 小时没处理：标「较早」，发送前提示一次
export const DAY_MS = 86_400_000;

/** AI 日志里每份草稿最终的结果。 */
export const OUTCOME = Object.freeze({
  SENT: '已发送·原样',
  SENT_EDITED: '已发送·编辑后',
  APPLIED: '只应用建议',
  DISCARDED: '作废',
  REPLACED: '过时被替换',
  REGENERATED: '重新生成被替换',
  TAKEOVER: '人工接管作废',
  INELIGIBLE: '不再符合条件',
  HANDOFF: '转人工',
  WAIT: '不回复',
});

/** 报表里的 AI 草稿事件（EVENT.AI_DRAFT 的 result）。 */
export const DRAFT_EVENT = Object.freeze({ CREATED: '生成', SENT: '原样发送', SENT_EDITED: '编辑后发送', APPLIED: '只应用建议', DISCARDED: '作废', HANDOFF: '转人工' });

const str = (v) => String(v ?? '').trim();
const normText = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();

/**
 * AI 的建议（每项一个勾选框，默认都勾上）：想要的产品（v0.18.2）、合作阶段、收货时间、回访、报名待审核。和表里现在一样的不列。
 * final 是 validateOutput 的 final；record 是生成时的记录。
 */
export function suggestionsOf(final, record) {
  const out = [];
  const wanted = str(final?.wantedProduct);
  if (wanted && wanted !== str(record?.[WANTED_COL])) out.push({ key: 'wantedProduct', label: `${WANTED_COL} → ${wanted}`, value: wanted });
  const stage = str(final?.stage);
  if (stage && stage !== str(record?.合作阶段)) out.push({ key: 'stage', label: `合作阶段 → ${stage}`, value: stage });
  const date = str(final?.receivedDate);
  if (date) out.push({ key: 'receivedDate', label: `收货时间 → ${date}`, value: date });
  const days = Number(final?.revisitDays);
  if (final?.revisitDays !== null && final?.revisitDays !== undefined && final?.revisitDays !== '' && Number.isFinite(days) && days > 0) out.push({ key: 'revisitDays', label: `建议 ${days} 天后回访`, value: days });
  // 对方说已经填好报名（v0.18.0）：报名审核 → 待审核（还没提供或被退回时才建议；AI 不能判已通过）
  const signup = str(record?.[REVIEW_COL.signup]) || REVIEW.NONE;
  if (final?.signupClaimed && (signup === REVIEW.NONE || signup === REVIEW.BACK)) out.push({ key: 'signup', label: `${REVIEW_COL.signup} → ${REVIEW.PENDING}`, value: REVIEW.PENDING });
  return out;
}

/**
 * 到点调用 AI 后的结果 → 要不要草稿。返回 { draft（没有时 null）, notify: { title, message } | null, outcome（直接写进日志的结果，没有时空）, event }。
 * res：runOnce 的结果（ok、errors、out、final）；images：[{ id 图片 id, asset 素材编号, name }]。
 */
export function draftFromResult({ phone, chatId = '', record, stage, res, images = [], logId = '', at = Date.now(), takeover = false }) {
  const name = str(record?.客户名) || phone;
  const action = res?.final?.action;
  // takeover：人工跟进中也生成的草稿（v0.18.0），侧边栏标「你正在跟进」
  const base = { phone, chatId, name, stage, logId, at, rulesVersion: res?.rulesVersion ?? 0, ...(takeover ? { takeover: true } : {}) };
  if (action === 'reply' && res.ok) {
    return {
      draft: {
        ...base,
        id: `d_${at.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: DRAFT_KIND.REPLY,
        status: DRAFT_STATUS.READY,
        reply: res.final.reply,
        images,
        reason: str(res.out?.reason),
        suggestions: suggestionsOf(res.final, record),
      },
      notify: { title: `${name} 的回复草稿好了`, message: '在侧边栏「AI 草稿」里确认后发送。' },
      outcome: '',
      event: DRAFT_EVENT.CREATED,
    };
  }
  if (action === 'wait' && res.ok) {
    // 不用回复，但对方说填好了报名：放进「需要你处理」，让我勾选「报名审核 → 待审核」
    const sug = suggestionsOf(res.final, record);
    if (!sug.some((x) => x.key === 'signup')) return { draft: null, notify: null, outcome: OUTCOME.WAIT, event: '' };
    return {
      draft: { ...base, id: `h_${at.toString(36)}_${Math.random().toString(36).slice(2, 6)}`, kind: DRAFT_KIND.HANDOFF, status: DRAFT_STATUS.READY, reply: '', images: [], reason: str(res.out?.reason) || '对方说已经填好报名表', suggestions: sug },
      notify: { title: `${name} 说已经填好报名表`, message: '去后台核对；在侧边栏勾选「报名审核 → 待审核」。' },
      outcome: OUTCOME.HANDOFF,
      event: DRAFT_EVENT.HANDOFF,
    };
  }
  // handoff，或者校验没通过（按 handoff 处理，理由写失败原因）
  const reason = res.ok ? str(res.out?.reason) || 'AI 判断需要你处理' : `校验没通过：${(res.errors || []).join('；') || '未知原因'}`;
  return {
    draft: { ...base, id: `h_${at.toString(36)}_${Math.random().toString(36).slice(2, 6)}`, kind: DRAFT_KIND.HANDOFF, status: DRAFT_STATUS.READY, reply: '', images: [], reason, suggestions: res.ok ? suggestionsOf(res.final, record) : [] },
    // 想要别的产品（v0.18.2）：通知里直接写出来
    notify: res.ok && res.final.wantedProduct ? { title: `${name} 想要别的产品`, message: `${res.final.wantedProduct}`.slice(0, 200) } : { title: `${name} 需要你处理`, message: reason.slice(0, 200) },
    outcome: OUTCOME.HANDOFF,
    event: DRAFT_EVENT.HANDOFF,
  };
}

/** 超过 24 小时没处理：「较早」，仍可发送，但发送前提示一次。 */
export const isOld = (draft, now = Date.now()) => Number.isFinite(draft?.at) && now - draft.at >= DRAFT_OLD_MS;

/**
 * 草稿还能不能留着（侧边栏读取、发送前、30 分钟复查时都查一次）。
 * 只看这几项：不在数据表、黑名单、人工跟进中、合作阶段不由 AI 负责。AI 关了、账号被封不作废（草稿还在，发送时再说）。
 * 返回作废原因，能留着返回空。
 */
export function draftInvalidReason({ inTable, blacklisted, takeover, stage, manual = false }) {
  if (!inTable) return '不在数据表';
  if (blacklisted) return '黑名单';
  // 我让 AI 写的（v0.18.1，manual）：人工跟进中、阶段不由 AI 负责也保留
  if (manual) return '';
  if (takeover) return '人工跟进中';
  const info = stageInfo(stage);
  if (!info || info.gate || info.end || info.talker !== 'ai') return `当前阶段「${stage || '空'}」不由 AI 负责`;
  return '';
}

/** 发出去的和 AI 写的不一样吗（文字改过，或者去掉了图片）。 */
export function isEdited(draft, text, imageIds = []) {
  if (normText(text) !== normText(draft?.reply)) return true;
  const orig = (draft?.images || []).map((i) => i.id);
  return orig.length !== imageIds.length || orig.some((id) => !imageIds.includes(id));
}

/**
 * 应用勾选的建议要做什么。record：现在的记录（不是生成时的）。chosen：勾选的 key 列表。
 * 返回 { stage（要改成的合作阶段，不改为空）, fields（一起写的列）, revisitDays, notes（没应用的说明）, prev, next, labels }。
 * 收货时间只在改完之后是「已收货」时写（不是已收货就跳过并说明）。
 */
export function planApply(record, suggestions, chosen = []) {
  const pick = new Map((suggestions || []).filter((s) => chosen.includes(s.key)).map((s) => [s.key, s.value]));
  const fields = {};
  const prev = {};
  const next = {};
  const labels = [];
  const notes = [];
  const curStage = str(record?.合作阶段);
  let stage = '';
  if (pick.has('stage') && str(pick.get('stage')) !== curStage) stage = str(pick.get('stage'));
  if (pick.has('wantedProduct') && str(pick.get('wantedProduct')) !== str(record?.[WANTED_COL])) {
    fields[WANTED_COL] = str(pick.get('wantedProduct'));
    labels.push(`${WANTED_COL} → ${fields[WANTED_COL]}`);
  }
  const after = stage || curStage;
  if (pick.has('receivedDate')) {
    if (after === COOP.received) {
      fields.收货时间 = str(pick.get('receivedDate'));
      labels.push(`收货时间 → ${fields.收货时间}`);
    } else notes.push(`收货时间没写：合作阶段不是「${COOP.received}」`);
  }
  if (stage) labels.push(`合作阶段 → ${stage}`);
  for (const k of Object.keys(fields)) {
    prev[k] = String(record?.[k] ?? '');
    next[k] = fields[k];
  }
  if (stage) {
    prev.合作阶段 = curStage;
    next.合作阶段 = stage;
  }
  if (pick.has('signup')) {
    const cur = str(record?.[REVIEW_COL.signup]) || REVIEW.NONE;
    if (cur === REVIEW.NONE || cur === REVIEW.BACK) {
      fields[REVIEW_COL.signup] = REVIEW.PENDING;
      prev[REVIEW_COL.signup] = String(record?.[REVIEW_COL.signup] ?? '');
      next[REVIEW_COL.signup] = REVIEW.PENDING;
      labels.push(`${REVIEW_COL.signup} → ${REVIEW.PENDING}`);
    } else notes.push(`报名审核没改：现在是「${cur}」`);
  }
  const revisitDays = pick.has('revisitDays') ? Number(pick.get('revisitDays')) : 0;
  if (revisitDays > 0) labels.push(`${revisitDays} 天后回访`);
  return { stage, fields, revisitDays: revisitDays > 0 ? revisitDays : 0, notes, prev, next, labels };
}

/**
 * 回访记录：设定时记下应用完建议之后的合作阶段（stage）。回访主要用在「暂时不感兴趣」：
 * AI 常常同时建议「阶段 → 不感兴趣」和「N 天后回访」，所以要记应用之后的阶段，否则一起应用时回访会被立刻取消。
 */
export function makeRevisit({ days, stage, name = '', now = Date.now() }) {
  return { at: now, due: now + Math.round(days * DAY_MS), days, stage: str(stage), name: str(name), notified: false };
}

/**
 * 30 分钟复查一次回访：
 * - 记录没了 → cancel；合作阶段从设定时的阶段变成别的 → cancel（说明对方已经重新接上了）；
 * - 到期且还没提醒 → fire（通知我，列进「待我审核」）；其余 wait。
 * （我点「已回访」、给这位达人发出新的草稿、对方又主动发来消息时，由调用方直接取消。）
 */
export function revisitTick(entry, record, now = Date.now()) {
  if (!entry) return { action: 'none' };
  if (!record) return { action: 'cancel', reason: '数据表里没有这位达人了' };
  const stage = str(record.合作阶段);
  if (stage !== entry.stage) return { action: 'cancel', reason: `合作阶段从「${entry.stage || '空'}」变成了「${stage || '空'}」` };
  if (now >= entry.due && !entry.notified) return { action: 'fire' };
  return { action: 'wait' };
}

/** 发送 / 只应用 / 作废之后，草稿对应的日志结果和报表事件。 */
export function outcomeOf(kind, { edited = false } = {}) {
  if (kind === 'sent') return edited ? { outcome: OUTCOME.SENT_EDITED, event: DRAFT_EVENT.SENT_EDITED } : { outcome: OUTCOME.SENT, event: DRAFT_EVENT.SENT };
  if (kind === 'applied') return { outcome: OUTCOME.APPLIED, event: DRAFT_EVENT.APPLIED };
  if (kind === 'discarded') return { outcome: OUTCOME.DISCARDED, event: DRAFT_EVENT.DISCARDED };
  return { outcome: '', event: '' };
}

/** 报表：这段时间的 AI 草稿统计（EVENT.AI_DRAFT 事件，按 result 计数）。 */
export function draftStats(events, inRange = () => true) {
  const out = Object.fromEntries(Object.values(DRAFT_EVENT).map((k) => [k, 0]));
  for (const ev of events || []) if (ev?.type === 'AI 草稿' && inRange(ev) && ev.result in out) out[ev.result] += 1;
  return out;
}

// ---------- 自测 ----------

export function runSelfTests() {
  const results = [];
  const check = (name, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    results.push({ name, ok });
    if (!ok) console.error('✘', name, '\n  实际：', JSON.stringify(actual), '\n  期望：', JSON.stringify(expected));
  };
  const rec = { 客户名: 'Amy', 想要的产品: '', 合作阶段: COOP.first, 收货时间: '' };
  const okRes = (final, extra = {}) => ({ ok: true, errors: [], out: { reason: '对方愿意合作', ...extra }, final: { action: 'reply', reply: 'Hi!', images: [], wantedProduct: '', stage: '', receivedDate: '', revisitDays: null, ...final }, rulesVersion: 3 });

  // 草稿生成
  const r1 = draftFromResult({ phone: '15550001111', record: rec, stage: COOP.first, res: okRes({ stage: COOP.collect }), at: 1000, logId: 'l1' });
  check('reply → 草稿 + 通知', [r1.draft.kind, r1.draft.status, r1.draft.reply, r1.draft.logId, r1.notify.title, r1.event], ['reply', 'ready', 'Hi!', 'l1', 'Amy 的回复草稿好了', '生成']);
  check('建议：阶段（没有意向了）', r1.draft.suggestions.map((s) => s.label), [`合作阶段 → ${COOP.collect}`]);
  check('建议：和表里一样的不列', [suggestionsOf({ stage: COOP.first }, rec), suggestionsOf({ wantedProduct: 'bob wig' }, { ...rec, 想要的产品: 'bob wig' })], [[], []]);
  const rw = draftFromResult({ phone: '15550001111', record: rec, stage: COOP.first, res: { ...okRes({ action: 'handoff', reply: '', wantedProduct: 'short bob wig' }), out: { reason: '想要短发款' } } });
  check('想要别的产品：需要你处理 + 「想要的产品 → X」建议 + 通知写产品', [rw.draft.kind, rw.draft.suggestions.map((s) => s.label), rw.notify.title, rw.notify.message], ['handoff', ['想要的产品 → short bob wig'], 'Amy 想要别的产品', 'short bob wig']);
  check('应用：写进想要的产品', planApply(rec, rw.draft.suggestions, ['wantedProduct']).fields, { 想要的产品: 'short bob wig' });
  check('建议：收货时间、回访', suggestionsOf({ receivedDate: '2026-12-01', revisitDays: 30 }, rec).map((s) => s.key), ['receivedDate', 'revisitDays']);
  check('建议：回访 0 天不列', suggestionsOf({ revisitDays: 0 }, rec), []);
  const r2 = draftFromResult({ phone: '15550001111', record: rec, stage: COOP.first, res: { ...okRes({ action: 'handoff', reply: '' }), out: { reason: '问报酬' } } });
  check('handoff → 需要你处理', [r2.draft.kind, r2.draft.reason, r2.notify.title, r2.notify.message, r2.outcome, r2.event], ['handoff', '问报酬', 'Amy 需要你处理', '问报酬', '转人工', '转人工']);
  const r3 = draftFromResult({ phone: '15550001111', record: rec, stage: COOP.first, res: { ok: false, errors: ['回复里有网址', '缺少品牌链接'], out: null, final: { action: 'handoff', reply: '' } } });
  check('校验没通过 → 按 handoff，理由写失败原因', [r3.draft.kind, r3.draft.reason], ['handoff', '校验没通过：回复里有网址；缺少品牌链接']);
  const r4 = draftFromResult({ phone: '15550001111', record: rec, stage: COOP.first, res: okRes({ action: 'wait', reply: '' }) });
  check('wait → 不通知，只写日志', [r4.draft, r4.notify, r4.outcome], [null, null, '不回复']);
  const r5 = draftFromResult({ phone: '15550001111', record: { 手机号: '15550001111' }, stage: COOP.first, res: okRes({}) });
  check('没有客户名时用号码', r5.notify.title, '15550001111 的回复草稿好了');

  // 24 小时
  check('24 小时内不算较早', isOld({ at: 0 }, DRAFT_OLD_MS - 1), false);
  check('超过 24 小时标较早', isOld({ at: 0 }, DRAFT_OLD_MS), true);

  // 作废条件
  const base = { inTable: true, blacklisted: false, takeover: false, stage: COOP.collect };
  check('作废条件', [draftInvalidReason(base), draftInvalidReason({ ...base, inTable: false }), draftInvalidReason({ ...base, blacklisted: true }), draftInvalidReason({ ...base, takeover: true }), draftInvalidReason({ ...base, stage: '' }), draftInvalidReason({ ...base, stage: COOP.refused }), draftInvalidReason({ ...base, stage: COOP.manual })], ['', '不在数据表', '黑名单', '人工跟进中', '当前阶段「空」不由 AI 负责', `当前阶段「${COOP.refused}」不由 AI 负责`, `当前阶段「${COOP.manual}」不由 AI 负责`]);
  check('我让 AI 写的草稿：人工跟进中、人工讲解保留，黑名单和不在表作废', [draftInvalidReason({ ...base, manual: true, takeover: true, stage: COOP.manual }), draftInvalidReason({ ...base, manual: true, blacklisted: true }), draftInvalidReason({ ...base, manual: true, inTable: false })], ['', '黑名单', '不在数据表']);

  // 编辑
  const d = { reply: 'Hi  there', images: [{ id: 'img1' }, { id: 'img2' }] };
  check('只差空白不算改过', isEdited(d, 'Hi there', ['img1', 'img2']), false);
  check('文字改了算改过', isEdited(d, 'Hello there', ['img1', 'img2']), true);
  check('去掉一张图算改过', isEdited(d, 'Hi there', ['img1']), true);

  // 应用建议
  const sugg = suggestionsOf({ wantedProduct: 'curly wig', stage: COOP.collect, revisitDays: 7 }, rec);
  const p1 = planApply(rec, sugg, ['wantedProduct', 'stage', 'revisitDays']);
  check('应用：想要的产品 + 阶段 + 回访', [p1.stage, p1.fields, p1.revisitDays, p1.prev, p1.next], [COOP.collect, { 想要的产品: 'curly wig' }, 7, { 想要的产品: '', 合作阶段: COOP.first }, { 想要的产品: 'curly wig', 合作阶段: COOP.collect }]);
  const p2 = planApply(rec, sugg, ['wantedProduct']);
  check('只勾想要的产品', [p2.stage, p2.fields, p2.revisitDays], ['', { 想要的产品: 'curly wig' }, 0]);
  const ordered = { ...rec, 合作阶段: COOP.ordered };
  const s3 = suggestionsOf({ stage: COOP.received, receivedDate: '2026-12-10' }, ordered);
  check('收货时间：一起改成已收货时写', planApply(ordered, s3, ['stage', 'receivedDate']).fields, { 收货时间: '2026-12-10' });
  const p4 = planApply(ordered, s3, ['receivedDate']);
  check('收货时间：不是已收货不写，并说明', [p4.fields, p4.notes.length], [{}, 1]);
  check('收货时间：已经是已收货时直接写', planApply({ ...rec, 合作阶段: COOP.received }, s3, ['receivedDate']).fields, { 收货时间: '2026-12-10' });

  // 回访：同一份草稿同时应用「阶段 → 不感兴趣」和「30 天后回访」，回访保留；之后阶段改成收集资料，回访取消
  // 报名（v0.18.0）
  const s6 = suggestionsOf({ signupClaimed: true }, { ...rec, 报名审核: '' });
  check('对方说填好了报名：建议报名审核 → 待审核', [s6.map((x) => x.key), suggestionsOf({ signupClaimed: true }, { ...rec, 报名审核: '待审核' }).length, suggestionsOf({ signupClaimed: true }, { ...rec, 报名审核: '退回' }).length, suggestionsOf({ signupClaimed: true }, { ...rec, 报名审核: '已通过' }).length], [['signup'], 0, 1, 0]);
  check('应用报名建议：只改成待审核', [planApply({ ...rec, 报名审核: '' }, s6, ['signup']).fields, planApply({ ...rec, 报名审核: '已通过' }, s6, ['signup']).fields], [{ 报名审核: '待审核' }, {}]);
  const w6 = draftFromResult({ phone: '15550009999', record: { ...rec, 报名审核: '' }, stage: COOP.collect, res: { ok: true, final: { action: 'wait', signupClaimed: true }, out: { reason: '' } } });
  check('wait 但说填好了报名：放进需要你处理', [w6.draft?.kind, w6.draft?.suggestions.map((x) => x.key)], [DRAFT_KIND.HANDOFF, ['signup']]);
  const t6 = draftFromResult({ phone: '15550009999', record: rec, stage: COOP.collect, takeover: true, res: { ok: true, final: { action: 'reply', reply: 'hi' }, out: {} } });
  check('人工跟进中生成的草稿带标记', t6.draft.takeover, true);
  const s5 = suggestionsOf({ stage: COOP.refused, revisitDays: 30 }, rec);
  const p5 = planApply(rec, s5, ['stage', 'revisitDays']);
  const rv = makeRevisit({ days: p5.revisitDays, stage: p5.stage || rec.合作阶段, name: 'Amy', now: 0 });
  const afterApply = { ...rec, 合作阶段: COOP.refused };
  check('一起应用不感兴趣 + 30 天回访：回访记的是应用后的阶段', [rv.stage, rv.due], [COOP.refused, 30 * DAY_MS]);
  check('一起应用后马上复查：回访保留', revisitTick(rv, afterApply, 60_000).action, 'wait');
  check('到期提醒一次', [revisitTick(rv, afterApply, 30 * DAY_MS).action, revisitTick({ ...rv, notified: true }, afterApply, 31 * DAY_MS).action], ['fire', 'wait']);
  check('之后阶段改成收集资料：回访取消', revisitTick(rv, { ...rec, 合作阶段: COOP.collect }, 60_000).action, 'cancel');
  check('记录没了：回访取消', revisitTick(rv, null, 0).action, 'cancel');

  // 日志结果
  check('结果字段', [outcomeOf('sent').outcome, outcomeOf('sent', { edited: true }).outcome, outcomeOf('applied').outcome, outcomeOf('discarded').outcome, OUTCOME.REPLACED, OUTCOME.TAKEOVER], ['已发送·原样', '已发送·编辑后', '只应用建议', '作废', '过时被替换', '人工接管作废']);
  check('报表统计', draftStats([{ type: 'AI 草稿', result: '生成' }, { type: 'AI 草稿', result: '生成' }, { type: 'AI 草稿', result: '编辑后发送' }, { type: 'AI 草稿', result: '转人工' }, { type: '自动回复' }]), { 生成: 2, 原样发送: 0, 编辑后发送: 1, 只应用建议: 0, 作废: 0, 转人工: 1 });

  const failed = results.filter((r) => !r.ok);
  console.log(`ai-drafts.js 自测：${failed.length ? `失败 ${failed.length}/${results.length}` : `通过 ${results.length}/${results.length}`}`);
  return failed.length === 0;
}
