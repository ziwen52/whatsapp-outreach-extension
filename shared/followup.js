// 自动跟进（多轮建联）的规则：轮数、等待时间、每轮话术、拒绝词、聊天消息的整理。纯函数，可在 Node 里自测。
//
// 第 1 轮是初次打招呼（用设置里的开场白模板），第 2~N 轮是跟进（每轮一个话术组）。
// 第 n 轮发出后，等「第 n→n+1 轮的等待时间」，期间对方没有回复就发第 n+1 轮；发完最后一轮仍没回复 → 已结束-无回复。
import { splitTemplates, renderTemplate } from './template.js';

export const MIN_ROUNDS = 1;
export const MAX_ROUNDS = 5;
export const LAST_MESSAGE_MAX = 200;
const UNIT_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
export const UNIT_LABEL = { minute: '分钟', hour: '小时', day: '天' };

/** 总轮数（1~5）。 */
export function totalRounds(settings) {
  const n = Math.floor(Number(settings?.followUpRounds));
  return Number.isFinite(n) ? Math.min(MAX_ROUNDS, Math.max(MIN_ROUNDS, n)) : 3;
}

/** 第 round 轮发出后，到下一轮的等待时间（毫秒）。 */
export function waitAfterRound(settings, round) {
  const w = (settings?.followUpWaits || [])[round - 1] || { value: 48, unit: 'hour' };
  const value = Math.max(0, Number(w.value) || 0);
  return Math.round(value * (UNIT_MS[w.unit] || UNIT_MS.hour));
}

/** 第 round 轮发出后的「下次跟进时间」（毫秒）；已经是最后一轮时返回 null。 */
export function nextFollowUpAt(settings, round, sentAt) {
  if (round >= totalRounds(settings)) return null;
  return sentAt + waitAfterRound(settings, round);
}

const pad = (n) => String(n).padStart(2, '0');

export function formatDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 「2026-12-03 10:00:00」「2026/12/3 10:00」等本地时间文字 → 毫秒；无法识别时返回 NaN。 */
export function parseDateTime(text) {
  const s = String(text ?? '').trim();
  if (!s) return NaN;
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
  const t = Date.parse(s);
  return Number.isNaN(t) ? NaN : t;
}

/** 已发到第几轮（表格里的「跟进轮次」）；空或无法识别时按已发 1 轮算。 */
export function sentRounds(record) {
  const n = Math.floor(Number(String(record?.跟进轮次 ?? '').replace(/\D/g, '')));
  return n >= 1 ? n : 1;
}

const normalize = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 选第 round 轮（≥2）的跟进话术。candidates：适用于这位客户的、启用的跟进话术，已替换好变量：
 * [{ id, round, text }] 或 [{ id, round, error }]（例如品牌没配置）。
 * 从本轮里随机选一条，跳过这位客户已经收到过的（usedTexts）；本轮都用过时，改用其他轮里没用过的。
 * 返回 { text, id } 或 { error }。
 */
export function chooseFollowUp(round, candidates = [], usedTexts = [], random = Math.random) {
  const used = new Set(usedTexts.map(normalize));
  const ownAll = candidates.filter((c) => c.round === round);
  if (!ownAll.length) return { error: `第 ${round} 轮跟进话术还没有填写（话术管理 → 新建，用途选第 ${round} 轮跟进）` };
  const own = ownAll.filter((c) => c.text);
  if (!own.length) return { error: ownAll.find((c) => c.error)?.error || `第 ${round} 轮跟进话术不能用` };
  const pick = (list) => list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  const fresh = own.filter((c) => !used.has(normalize(c.text)));
  if (fresh.length) {
    const c = pick(fresh);
    return { text: c.text, id: c.id };
  }
  const others = candidates.filter((c) => c.round !== round && c.text && !used.has(normalize(c.text)));
  if (others.length) {
    const c = pick(others);
    return { text: c.text, id: c.id };
  }
  return { error: '这位客户已经收到过所有跟进话术，为避免重复不再发送' };
}

// ---------- 回复后跟进 ----------
// 达人回复过、我（或插件）也回了消息，之后达人一直没动静：按设置 replyFollowUpRounds / replyFollowUpWaits 自动再发，最多 4 次。
// 达人再发来任何消息，次数从 0 重新算（anchor = 达人最后一条消息的时间）；轮到我回复（达人的消息比我新）时不发。

export const MAX_REPLY_FOLLOW = 4;

/** 回复后跟进的次数（0 = 关闭，最多 4）。 */
export function replyFollowRounds(settings) {
  const n = Math.floor(Number(settings?.replyFollowUpRounds));
  return Number.isFinite(n) ? Math.min(MAX_REPLY_FOLLOW, Math.max(0, n)) : 0;
}

/** 第 n 次回复后跟进之前的等待时间（毫秒）：第 1 次从我最后一条消息算起，之后从上一次跟进算起。 */
export function replyFollowWait(settings, n) {
  return waitAfterRound({ followUpWaits: settings?.replyFollowUpWaits }, Math.min(MAX_REPLY_FOLLOW, Math.max(1, n)));
}

/**
 * 这位达人的回复后跟进到没到时间。
 * info：{ lastIncomingAt 达人最后一条消息的时间, lastOutAt 我最后一条消息的时间, rf: coop_state.replyFollow[号码] }
 * 返回 { state: 'off' | 'none' | 'max' | 'due' | 'wait', dueAt, count, anchor, notified }
 *   none：达人没回复过，或者最后一条是达人发的（轮到我回复，不催）。
 */
export function replyFollowDue(settings, { lastIncomingAt = 0, lastOutAt = 0, rf = null } = {}, now = Date.now()) {
  const rounds = replyFollowRounds(settings);
  if (!rounds) return { state: 'off' };
  if (!(lastIncomingAt > 0) || !(lastOutAt > lastIncomingAt)) return { state: 'none' };
  const same = Boolean(rf) && rf.anchor === lastIncomingAt;
  const count = same ? Number(rf.count) || 0 : 0;
  const base = Math.max(lastOutAt, same ? Number(rf.lastAt) || 0 : 0);
  const dueAt = Math.max(base + replyFollowWait(settings, count + 1), same ? Number(rf.nextTryAt) || 0 : 0);
  const out = { dueAt, count, anchor: lastIncomingAt, notified: same && Boolean(rf.notified) };
  if (count >= rounds) return { ...out, state: 'max' };
  return { ...out, state: dueAt <= now ? 'due' : 'wait' };
}

/**
 * 选第 n 次回复后跟进的话术。own：用途「回复后第 N 次跟进」的候选 [{ id, round, text | error }]；
 * follow：没回复的跟进话术候选（round 2~5）；reuse：没有专门的话术时用「第 n+1 轮跟进」的话术。
 * 和跟进一样跳过这位达人收到过的文字（usedTexts）。返回 { text, id } 或 { error }。
 */
export function chooseReplyFollow(n, own = [], follow = [], usedTexts = [], { reuse = true, random = Math.random } = {}) {
  if (own.some((c) => c.round === n)) {
    const res = chooseFollowUp(n, own, usedTexts, random);
    if (!res.error || !reuse) return res.error ? { error: res.error.replace(/第 (\d) 轮跟进/g, '回复后第 $1 次跟进') } : res;
  }
  if (!reuse) return { error: `回复后第 ${n} 次跟进还没有话术（话术管理 → 新建，用途选「回复后第 ${n} 次跟进」）` };
  const res = chooseFollowUp(n + 1, follow, usedTexts, random);
  if (res.error && !follow.some((c) => c.round === n + 1)) return { error: `回复后第 ${n} 次跟进没有话术：请新建用途「回复后第 ${n} 次跟进」或「第 ${n + 1} 轮跟进」的话术` };
  return res;
}

/** 拒绝词列表（逗号、顿号或换行分隔）。 */
export function splitKeywords(text) {
  return String(text ?? '')
    .split(/[,，、\n]/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/** 文字里是否有拒绝类关键词：英文按整词匹配（stop 不会匹配 stopped），中文按包含匹配。返回命中的词或空。 */
export function matchRefusal(text, keywordsText) {
  const t = String(text ?? '').toLowerCase();
  if (!t.trim()) return '';
  for (const k of splitKeywords(keywordsText)) {
    if (/^[\x00-\x7f]+$/.test(k)) {
      const re = new RegExp(`(^|[^a-z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}($|[^a-z0-9])`, 'i');
      if (re.test(t)) return k;
    } else if (t.includes(k)) {
      return k;
    }
  }
  return '';
}

export { isSystemMessage, repliesSince } from '../content/drivers/common.js';
import { repliesSince } from '../content/drivers/common.js';

const TYPE_LABEL = {
  image: '[图片]',
  video: '[视频]',
  audio: '[语音]',
  ptt: '[语音]',
  voice: '[语音]',
  sticker: '[表情]',
  document: '[文件]',
  location: '[位置]',
  vcard: '[名片]',
  multi_vcard: '[名片]',
  call_log: '[通话]',
  revoked: '[已撤回的消息]',
  ciphertext: '[等待接收的消息]',
};

/** 消息类型的中文名（文字消息返回「文字」）。 */
export function typeName(type) {
  if (!type || type === 'chat' || type === 'text') return '文字';
  return (TYPE_LABEL[type] || '[其他消息]').replace(/[[\]]/g, '');
}

/** 一条客户消息 → 数据表里「最后客户消息」的内容：文字截断到 200 字；没有文字时写类型，例如「[图片]」。 */
export function lastMessageText(msg) {
  const text = normalize(msg?.text);
  if (text) return text.length > LAST_MESSAGE_MAX ? `${text.slice(0, LAST_MESSAGE_MAX - 1)}…` : text;
  return TYPE_LABEL[msg?.type] || '[其他消息]';
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/followup.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const s = {
    followUpRounds: 3,
    followUpWaits: [{ value: 48, unit: 'hour' }, { value: 3, unit: 'day' }],
    followUpTemplates: ['第二轮A {客户名}\n---\n第二轮B {客户名}', '第三轮A'],
    defaultName: 'there',
  };
  check('总轮数范围', totalRounds({ followUpRounds: 9 }) === 5 && totalRounds({ followUpRounds: 0 }) === 1 && totalRounds(s) === 3);
  check('等待时间（小时 / 天 / 分钟）', waitAfterRound(s, 1) === 48 * 3_600_000 && waitAfterRound(s, 2) === 3 * 86_400_000 && waitAfterRound({ followUpWaits: [{ value: 2, unit: 'minute' }] }, 1) === 120_000);
  check('下次跟进时间：最后一轮为空', nextFollowUpAt(s, 1, 0) === 48 * 3_600_000 && nextFollowUpAt(s, 3, 0) === null);
  const t = parseDateTime('2026-12-03 10:05:06');
  check('时间文字互转', formatDateTime(t) === '2026-12-03 10:05:06' && !Number.isNaN(parseDateTime('2026/12/3 10:05')) && Number.isNaN(parseDateTime('明天')));
  check('已发轮次', sentRounds({ 跟进轮次: '2' }) === 2 && sentRounds({ 跟进轮次: '' }) === 1 && sentRounds({ 跟进轮次: '第3轮' }) === 3);
  const cands = [
    { id: 'T2', round: 2, text: '第二轮A Amy' },
    { id: 'T3', round: 2, text: '第二轮B Amy' },
    { id: 'T4', round: 3, text: '第三轮A' },
  ];
  check('第 2 轮话术随机（带 ID）', JSON.stringify(chooseFollowUp(2, cands, [], () => 0.99)) === JSON.stringify({ text: '第二轮B Amy', id: 'T3' }));
  check('不重复：跳过已收到的', chooseFollowUp(2, cands, ['第二轮B Amy'], () => 0.99).text === '第二轮A Amy');
  check('本轮都用过 → 用其他轮没用过的', chooseFollowUp(2, cands, ['第二轮A Amy', '第二轮B Amy']).id === 'T4');
  check('全部用过 → 不发', Boolean(chooseFollowUp(3, cands, ['第二轮A Amy', '第二轮B Amy', '第三轮A']).error));
  check('话术为空 → 提示；品牌没配置 → 原因', chooseFollowUp(4, cands).error.includes('第 4 轮') && chooseFollowUp(5, [{ id: 'T9', round: 5, error: '找不到品牌' }]).error === '找不到品牌');
  const kw = 'stop, unsubscribe, no thanks, not interested, 不需要, 别发了';
  check('拒绝词：英文整词', matchRefusal('Please STOP texting me', kw) === 'stop' && matchRefusal('I stopped by', kw) === '');
  check('拒绝词：多词与中文', matchRefusal('no  thanks!', kw) === 'no thanks' && matchRefusal('我们不需要，谢谢', kw) === '不需要' && matchRefusal('sounds good', kw) === '');
  check('最后客户消息', lastMessageText({ text: 'a'.repeat(300) }).length === 200 && lastMessageText({ type: 'image' }) === '[图片]' && lastMessageText({ type: 'ptt' }) === '[语音]');
  const msgs = [
    { fromMe: true, at: 100, text: 'hi' },
    { fromMe: false, at: 50, text: 'old' },
    { fromMe: false, at: 200, type: 'e2e_notification' },
    { fromMe: false, at: 300, type: 'sticker' },
  ];
  check('since 之后的回复（系统消息不算，表情算）', repliesSince(msgs, 100).length === 1 && repliesSince(msgs, 400).length === 0);
  check('按位置判断回复', repliesSince(msgs, NaN, 0).length === 2 && repliesSince(msgs, NaN, 3).length === 0);
  // 回复后跟进
  const H = 3_600_000;
  const rs = { replyFollowUpRounds: 2, replyFollowUpWaits: [{ value: 48, unit: 'hour' }, { value: 72, unit: 'hour' }] };
  check('回复后跟进：关闭 / 没回复过 / 轮到我回复', replyFollowDue({}, { lastIncomingAt: 1, lastOutAt: 2 }).state === 'off' && replyFollowDue(rs, { lastIncomingAt: 0, lastOutAt: 5 }).state === 'none' && replyFollowDue(rs, { lastIncomingAt: 10, lastOutAt: 5 }).state === 'none');
  const d1 = replyFollowDue(rs, { lastIncomingAt: 100, lastOutAt: 200 }, 200 + 47 * H);
  const d2 = replyFollowDue(rs, { lastIncomingAt: 100, lastOutAt: 200 }, 200 + 48 * H);
  check('回复后第 1 次：我最后一条消息 + 48 小时', d1.state === 'wait' && d1.dueAt === 200 + 48 * H && d2.state === 'due' && d2.count === 0 && d2.anchor === 100);
  const after1 = { anchor: 100, count: 1, lastAt: 1000, nextTryAt: 0 };
  check('第 2 次从上一次跟进算 72 小时；次数用完 → max', replyFollowDue(rs, { lastIncomingAt: 100, lastOutAt: 1000, rf: after1 }, 1000 + 72 * H).state === 'due' && replyFollowDue(rs, { lastIncomingAt: 100, lastOutAt: 1000, rf: { ...after1, count: 2 } }, 1e15).state === 'max');
  check('达人又回复 → 次数清零；推迟时间生效', replyFollowDue(rs, { lastIncomingAt: 5000, lastOutAt: 6000, rf: { ...after1, count: 2 } }, 1e15).count === 0 && replyFollowDue(rs, { lastIncomingAt: 100, lastOutAt: 200, rf: { anchor: 100, count: 0, nextTryAt: 1e14 } }, 1e13).state === 'wait');
  const follow = [
    { id: 'F2', round: 2, text: '跟进二' },
    { id: 'F3', round: 3, text: '跟进三' },
  ];
  check('回复后跟进的话术：专门的优先；没有就沿用第 n+1 轮；关掉沿用要提示', chooseReplyFollow(1, [{ id: 'R1', round: 1, text: '专门' }], follow).id === 'R1' && chooseReplyFollow(1, [], follow).id === 'F2' && chooseReplyFollow(2, [], follow).id === 'F3' && chooseReplyFollow(1, [], follow, [], { reuse: false }).error.includes('回复后第 1 次'));
  check('回复后跟进：都发过了 → 不发', Boolean(chooseReplyFollow(1, [], follow, ['跟进二', '跟进三']).error) && chooseReplyFollow(3, [], follow).error.includes('第 4 轮'));
  const total = 21;
  console.log(`followup.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
