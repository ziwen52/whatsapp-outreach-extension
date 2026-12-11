// 达人合作流程（v0.15.0）的纯函数：阶段变化的附带改动、收到消息后的识别结果、主动联系的号码要不要建档、
// 下单后问收货的提醒安排。都不碰存储，可在 Node 里自测；读写在 datasource/index.js（changeStage）和 background/autoreply.js。
// 阶段本身（名字、属性、允许的变化）在 datasource/schema.js。
import { COOP, FLOW_END_STAGES, canChangeStage, mapOldStage, BY, stageInfo, AI_STAGE_TRANSITIONS } from '../datasource/schema.js';
import { findAmazonProfile, findTikTokProfile, findLinks, isVideoMessage, linkRank } from './coop-detect.js';

const DAY_MS = 86_400_000;
export const RECEIPT_MAX = 3;
export const RECEIPT_DEFAULT_DAYS = Object.freeze([3, 6, 10]);

const pad = (n) => String(n).padStart(2, '0');
/** 数据表里的时间格式（和队列写的一致）。 */
export function formatTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const blank = (v) => !String(v ?? '').trim();

/**
 * 改成 to 时要一起写的列，以及其他附带动作：
 * - 停止跟进的阶段：清空「下次跟进时间」；
 * - 已下单：「下单时间」空着就填现在，安排问收货提醒（receipt: 'plan'）；
 * - 已收货：「收货时间」空着就填现在；已收货和结束状态取消问收货提醒（receipt: 'cancel'），离开「已下单」也取消；
 * - 骗子：加入黑名单（blacklist: true）。
 */
export function stageEffects(record, to, now = Date.now()) {
  const from = mapOldStage(record?.合作阶段);
  const patch = {};
  const info = stageInfo(to);
  if (info?.stopFollowUp) patch.下次跟进时间 = '';
  if (to === COOP.ordered && blank(record?.下单时间)) patch.下单时间 = formatTime(now);
  if (to === COOP.received && blank(record?.收货时间)) patch.收货时间 = formatTime(now);
  let receipt = null;
  if (to === COOP.ordered && from !== COOP.ordered) receipt = 'plan';
  else if (to !== COOP.ordered && (from === COOP.ordered || to === COOP.received || FLOW_END_STAGES.includes(to))) receipt = 'cancel';
  return { patch, receipt, blacklist: Boolean(info?.blacklist) };
}

/** 设置里的「下单后第几天问收货」：最多 3 个正数，从小到大；没设过用 3、6、10。 */
export function receiptDays(value) {
  const list = Array.isArray(value) ? value : RECEIPT_DEFAULT_DAYS;
  const days = [...new Set(list.map(Number).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.round(n * 10) / 10))].sort((a, b) => a - b);
  return days.slice(0, RECEIPT_MAX);
}

/** 下单后的问收货提醒：{ orderedAt, days, sent, next, dueAt }。days 为空表示不提醒（返回 null）。 */
export function planReceipt(orderedAt, days) {
  const list = receiptDays(days);
  if (!list.length) return null;
  return { orderedAt, days: list, sent: 0, next: orderedAt + list[0] * DAY_MS, dueAt: 0 };
}

/**
 * 到点检查：返回 { entry, fire }。fire 为真表示现在该提醒一次（通知 +「待我审核」里列出来）。
 * 错过了好几次（例如电脑关了几天）只提醒一次，跳到下一个还没到的时间。全部提醒完 next = 0，但 dueAt 保留到我点「已问过」。
 */
export function receiptTick(entry, now = Date.now()) {
  if (!entry || !entry.next || now < entry.next) return { entry, fire: false };
  let sent = entry.sent;
  while (sent < entry.days.length && entry.orderedAt + entry.days[sent] * DAY_MS <= now) sent += 1;
  const next = sent < entry.days.length ? entry.orderedAt + entry.days[sent] * DAY_MS : 0;
  return { entry: { ...entry, sent, next, dueAt: now }, fire: true };
}

/**
 * 收到一条消息后的识别结果（只看文字和消息类型）：
 * - fill：要写进列的值（亚马逊主页、TK 账号）：空列直接写；比列里的更可信（主页 > 评论 > 待核对 / 商品）也直接替换；
 * - pending：和列里的一样可信、但不一样的值（不覆盖，存起来让我选）；不如列里可信的忽略；
 * - found：识别到了什么（links 是消息里所有的链接；存进 contacts[号码].signals）；
 * - advance：要推进到的阶段（已建联 / 收集资料 + 消息里有任何链接 → 资料待审核；待验证视频 + 视频消息 → 视频待审核），没有就空。
 *   只发 @用户名（没有链接）不推进，只填 TK 账号。
 */
export function readIncoming(record, text, type = '') {
  const found = { links: findLinks(text), amazon: findAmazonProfile(text), tk: findTikTokProfile(text), video: isVideoMessage(type) };
  const fill = {};
  const pending = {};
  if (record) {
    for (const [col, value] of [['亚马逊主页', found.amazon], ['TK 账号', found.tk]]) {
      if (!value) continue;
      const cur = String(record[col] ?? '').trim();
      if (cur.toLowerCase() === value.toLowerCase()) continue; // 同一个链接重复发：什么都不做
      const [now, next] = [linkRank(cur), linkRank(value)];
      if (next > now) fill[col] = value; // 空列，或更可信（评论 → 主页、待核对 → 评论 …）：直接写
      else if (next === now) pending[col] = value; // 一样可信但不一样：等我选
      // 不如列里的可信：忽略
    }
  }
  const stage = mapOldStage(record?.合作阶段);
  let advance = '';
  if (record && (stage === COOP.first || stage === COOP.collect) && found.links.length) advance = COOP.profileReview;
  else if (record && stage === COOP.videoPending && found.video) advance = COOP.videoReview;
  return { found, fill, pending, advance };
}

/**
 * 不在数据表里的号码主动发来消息：要不要给他建档。
 * 只给单聊建（群聊、广播、频道、状态在 wa-js 那边已经过滤，这里再按 chatId 兜底）；黑名单里的不建；设置关掉了不建。
 */
export function shouldCreateRecord({ phone, chatId = '', exists, blacklisted, enabled }) {
  if (!enabled || exists || blacklisted || !phone) return false;
  if (chatId && !/@(c\.us|lid|s\.whatsapp\.net)$/.test(chatId)) return false;
  return /^\d{6,15}$/.test(phone);
}

// ---- 自测 ----
// 运行方式（在项目根目录）：node -e "import('./shared/flow.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  let total = 0;
  const check = (name, got, want) => {
    total += 1;
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  const ok = (from, to, by) => canChangeStage(from, to, by).ok;
  check('AI 只能做规定的三种变化', [
    ok('已建联', '收集资料', BY.AI),
    ok('已下单', '已收货', BY.AI),
    ok('视频待审核', '不感兴趣', BY.AI),
  ], [true, true, true]);
  check('报名完全由我确认：AI 不能推进报名', [ok('待填报名', '报名待确认', BY.AI), ok('待填报名', '人工讲解', BY.AI), ok('待填报名', '人工讲解', BY.ME), ok('待填报名', '报名待确认', BY.ME)], [false, false, true, true]);
  check('AI 不能过关卡、不能改结束状态', [
    ok('收集资料', '资料待审核', BY.AI),
    ok('资料待审核', '待验证视频', BY.AI),
    ok('视频待审核', '待填报名', BY.AI),
    ok('报名待确认', '人工讲解', BY.AI),
    ok('人工讲解', '已下单', BY.AI),
    ok('收集资料', '骗子', BY.AI),
    ok('不感兴趣', '收集资料', BY.AI),
    ok('骗子', '不感兴趣', BY.AI),
    ok('', '收集资料', BY.AI),
  ], [false, false, false, false, false, false, false, false, false]);
  check('AI 的变化清单就是三条', AI_STAGE_TRANSITIONS.length, 3);
  check('规则：开场白、建档、发链接、视频、拒绝词', [
    ok('', '已建联', BY.RULE),
    ok('', '收集资料', BY.RULE),
    ok('收集资料', '资料待审核', BY.RULE) && ok('已建联', '资料待审核', BY.RULE),
    ok('待验证视频', '视频待审核', BY.RULE),
    ok('已下单', '不感兴趣', BY.RULE),
    ok('资料待审核', '待验证视频', BY.RULE),
    ok('已建联', '收集资料', BY.RULE),
  ], [true, true, true, true, true, false, false]);
  check('我可以随便改，但必须是流程里的阶段', [ok('人工讲解', '收集资料', BY.ME), ok('骗子', '', BY.ME), ok('已建联', '有意向', BY.ME), ok('x', 'x', BY.AI)], [true, true, false, true]);
  check('旧阶段换成新流程', ['已建联', '有意向', '已确认', '待寄样', '已寄样', '已收货', '视频已发布', '已完成', '不感兴趣', '不符合要求', '自定义', ''].map(mapOldStage), [
    '已建联', '收集资料', '人工讲解', '人工讲解', '已下单', '已收货', '已收货', '已收货', '不感兴趣', '不符合要求', '自定义', '',
  ]);

  const t0 = new Date(2026, 11, 1, 10, 0, 0).getTime();
  const e1 = stageEffects({ 合作阶段: '人工讲解', 下单时间: '' }, '已下单', t0);
  check('已下单：填下单时间、安排提醒、停止跟进', [e1.patch.下单时间, e1.receipt, e1.patch.下次跟进时间, e1.blacklist], ['2026-12-01 10:00:00', 'plan', '', false]);
  check('已下单：下单时间已有不覆盖', stageEffects({ 合作阶段: '人工讲解', 下单时间: '2026-11-30 09:00:00' }, '已下单', t0).patch.下单时间, undefined);
  const e2 = stageEffects({ 合作阶段: '已下单' }, '已收货', t0);
  check('已收货：填收货时间、取消提醒', [e2.patch.收货时间, e2.receipt], ['2026-12-01 10:00:00', 'cancel']);
  check('结束状态 / 退回都取消提醒', [stageEffects({ 合作阶段: '已下单' }, '不感兴趣', t0).receipt, stageEffects({ 合作阶段: '已下单' }, '人工讲解', t0).receipt, stageEffects({ 合作阶段: '收集资料' }, '资料待审核', t0).receipt], ['cancel', 'cancel', null]);
  check('骗子 → 黑名单；不感兴趣、不符合要求不拉黑', [stageEffects({ 合作阶段: '视频待审核' }, '骗子').blacklist, stageEffects({}, '不感兴趣').blacklist, stageEffects({}, '不符合要求').blacklist], [true, false, false]);
  check('早期阶段不停止跟进', Object.hasOwn(stageEffects({}, '收集资料').patch, '下次跟进时间'), false);

  check('问收货的天数', [receiptDays(undefined), receiptDays([10, '3', 0, -1, 6, 6, 20]), receiptDays([])], [[3, 6, 10], [3, 6, 10], []]);
  const plan = planReceipt(t0, [3, 6, 10]);
  check('安排：第 3 天第一次', [plan.sent, plan.next - t0], [0, 3 * DAY_MS]);
  check('没到时间不提醒', receiptTick(plan, t0 + 2 * DAY_MS).fire, false);
  const r1 = receiptTick(plan, t0 + 3 * DAY_MS + 1);
  check('第 3 天提醒，下一次第 6 天', [r1.fire, r1.entry.sent, r1.entry.next - t0], [true, 1, 6 * DAY_MS]);
  const r2 = receiptTick(r1.entry, t0 + 11 * DAY_MS);
  check('错过好几次只提醒一次，最多 3 次', [r2.fire, r2.entry.sent, r2.entry.next], [true, 3, 0]);
  check('提醒完不再提醒', receiptTick(r2.entry, t0 + 30 * DAY_MS).fire, false);
  check('天数为空不安排', planReceipt(t0, []), null);

  const empty = (stage) => ({ 合作阶段: stage, 亚马逊主页: '', 'TK 账号': '' });
  const a = readIncoming(empty('已建联'), 'my store https://www.amazon.com/shop/amyhair');
  check('已建联：发单个亚马逊链接 → 填入并进资料待审核', [a.fill, a.advance], [{ 亚马逊主页: 'https://www.amazon.com/shop/amyhair' }, '资料待审核']);
  const a2 = readIncoming(empty('收集资料'), 'https://amzn.eu/d/abc1');
  check('收集资料：只发亚马逊短链接 → 资料待审核（待核对）', [a2.fill, a2.advance], [{ 亚马逊主页: '[待核对] https://amzn.eu/d/abc1' }, '资料待审核']);
  const t = readIncoming(empty('收集资料'), 'https://www.tiktok.com/@amy_hair');
  check('只发 TK 链接 → 资料待审核', [t.fill, t.advance], [{ 'TK 账号': '@amy_hair' }, '资料待审核']);
  const b = readIncoming(empty('收集资料'), 'tiktok @amy_hair');
  check('只发 @用户名：填 TK 账号，不进关卡', [b.fill, b.advance], [{ 'TK 账号': '@amy_hair' }, '']);
  const o = readIncoming(empty('已建联'), 'my insta https://www.instagram.com/amy');
  check('其他链接：不填列，也进资料待审核', [o.fill, o.advance, o.found.links], [{}, '资料待审核', ['https://www.instagram.com/amy']]);
  const p = readIncoming(empty('收集资料'), 'https://www.amazon.com/dp/B0ABC12345?th=1');
  check('商品链接加「[商品] 」也填进来', [p.fill, p.advance], [{ 亚马逊主页: '[商品] https://www.amazon.com/dp/B0ABC12345' }, '资料待审核']);
  const c = readIncoming({ 合作阶段: '已建联', 亚马逊主页: 'https://www.amazon.com/shop/old1', 'TK 账号': '@amy' }, 'new one https://www.amazon.com/shop/new2 and @bea');
  check('一样可信的不覆盖，存成新值待选', [c.fill, c.pending], [{}, { 亚马逊主页: 'https://www.amazon.com/shop/new2', 'TK 账号': '@bea' }]);
  const rv = '[评论] https://amazon.com/gp/customer-reviews/R3TKUMTZ1P1K42';
  const d = readIncoming(empty('收集资料'), 'https://amazon.com/gp/customer-reviews/R3TKUMTZ1P1K42?ref=pf_ov_at_pdctrvw_srp');
  check('评论链接：带前缀填入并进资料待审核', [d.fill.亚马逊主页, d.advance], [rv, '资料待审核']);
  const in2 = (cur, text) => readIncoming({ 合作阶段: '资料待审核', 亚马逊主页: cur, 'TK 账号': '@amy' }, text);
  check('优先级：高的直接替换低的（不进待选）', [
    in2(rv, 'https://www.amazon.com/shop/amyhair').fill,
    in2('[待核对] https://a.co/d/1', 'https://amazon.com/gp/customer-reviews/R9').fill,
    in2('[商品] https://amazon.com/dp/B01', 'https://a.co/d/2').pending,
  ], [{ 亚马逊主页: 'https://www.amazon.com/shop/amyhair' }, { 亚马逊主页: '[评论] https://amazon.com/gp/customer-reviews/R9' }, { 亚马逊主页: '[待核对] https://a.co/d/2' }]);
  const f = in2('https://www.amazon.com/shop/amyhair', 'https://amazon.com/gp/customer-reviews/R9XYZ https://a.co/d/3 https://amazon.com/dp/B02');
  check('低的不替换高的，也不进待选', [f.fill, f.pending], [{}, {}]);
  const tk = readIncoming({ 合作阶段: '资料待审核', 亚马逊主页: '', 'TK 账号': '[待核对] https://vm.tiktok.com/ZM1/' }, '@amy_hair');
  check('TK：@用户名替换待核对的短链接', tk.fill, { 'TK 账号': '@amy_hair' });
  const g = in2(rv, 'https://amazon.com/gp/customer-reviews/R3TKUMTZ1P1K42?ref=x');
  check('同一个链接重复发：不填、不待选', [g.fill, g.pending], [{}, {}]);
  check('资料待审核里再发链接：填列但不再推进', [in2('', 'https://a.co/d/5').fill, in2('', 'https://a.co/d/5').advance], [{ 亚马逊主页: '[待核对] https://a.co/d/5' }, '']);
  check('其他阶段发链接不触发', ['待验证视频', '人工讲解', '已下单', '不感兴趣', ''].map((st) => readIncoming(empty(st), 'https://www.amazon.com/shop/x').advance), ['', '', '', '', '']);
  check('待验证视频 + 视频消息 → 视频待审核', [readIncoming({ 合作阶段: '待验证视频' }, '[video]', 'video').advance, readIncoming({ 合作阶段: '待验证视频' }, 'photo', 'image').advance, readIncoming({ 合作阶段: '收集资料' }, '', 'video').advance], ['视频待审核', '', '']);
  check('旧阶段名「有意向」按收集资料处理', readIncoming({ 合作阶段: '有意向', 亚马逊主页: '', 'TK 账号': '' }, 'a.co/d/1').advance, '资料待审核');

  const base = { phone: '15550001234', chatId: '15550001234@c.us', exists: false, blacklisted: false, enabled: true };
  check('主动联系的新号码建档', shouldCreateRecord(base), true);
  check('不建档：已有记录 / 黑名单 / 设置关闭 / 群聊 / 广播 / 频道', [
    shouldCreateRecord({ ...base, exists: true }),
    shouldCreateRecord({ ...base, blacklisted: true }),
    shouldCreateRecord({ ...base, enabled: false }),
    shouldCreateRecord({ ...base, chatId: '1203630@g.us' }),
    shouldCreateRecord({ ...base, chatId: 'status@broadcast' }),
    shouldCreateRecord({ ...base, chatId: '1203631@newsletter' }),
    shouldCreateRecord({ ...base, phone: '' }),
  ], [false, false, false, false, false, false, false]);

  console.log(`flow.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
