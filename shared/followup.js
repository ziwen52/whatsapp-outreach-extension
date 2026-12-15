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
/** 记进「发过的话术」用的键：有文字用文字，只有图片用话术 ID（v0.18.1）。 */
export function sentKey(text, id) {
  const t = normalize(text);
  return t || (id ? `#话术:${id}` : '');
}

export function chooseFollowUp(round, candidates = [], usedTexts = [], random = Math.random) {
  const used = new Set(usedTexts.map(normalize));
  const ownAll = candidates.filter((c) => c.round === round);
  if (!ownAll.length) return { error: `第 ${round} 轮跟进话术还没有填写（话术管理 → 新建，用途选第 ${round} 轮跟进）` };
  const ok = (c) => !c.error && (c.text || c.images?.length);
  const own = ownAll.filter(ok);
  if (!own.length) return { error: ownAll.find((c) => c.error)?.error || `第 ${round} 轮跟进话术不能用` };
  const pick = (list) => list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  const out = (c) => ({ text: c.text || '', id: c.id, ...(c.images?.length ? { images: c.images } : {}) });
  const fresh = own.filter((c) => !used.has(sentKey(c.text, c.id)));
  if (fresh.length) return out(pick(fresh));
  const others = candidates.filter((c) => c.round !== round && ok(c) && !used.has(sentKey(c.text, c.id)));
  if (others.length) return out(pick(others));
  return { error: '这位客户已经收到过所有跟进话术，为避免重复不再发送' };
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

// ---------- v0.18.1：一次性修复「WhatsApp 系统提示被当成回复」 ----------

/** wa-js 驱动开始收消息的日子（之前的「最后回复时间」不是 wa-js 写的，不动）。 */
export const FAKE_REPLY_SINCE = '2026-12-08';
export const FAKE_REPLY_WINDOW_MS = 10_000;

/**
 * 挑出「最后回复时间」和开场白「发送时间」相差 10 秒以内的记录（发送时间在 since 当天或之后）。
 * 之后有过真实回复的，「最后回复时间」已经被改写成更晚的时间，不会被挑中。
 */
export function findFakeReplies(records, { since = FAKE_REPLY_SINCE, windowMs = FAKE_REPLY_WINDOW_MS } = {}) {
  const from = parseDateTime(since);
  return (records || []).filter((r) => {
    const sent = parseDateTime(r?.发送时间);
    const reply = parseDateTime(r?.最后回复时间);
    if (Number.isNaN(sent) || Number.isNaN(reply) || sent < from) return false;
    return Math.abs(reply - sent) <= windowMs;
  });
}

/**
 * 修复一条：状态改回「已建联·等待回复」并按跟进设置重新排（和发送后一样：还有下一轮 → 待跟进 + 下次跟进时间，
 * 从「上次发送时间」算；已经过了的就是现在到期）；清空最后回复时间、最后客户消息。合作阶段不动。
 */
export function fakeReplyFix(record, settings) {
  const round = sentRounds(record);
  const total = totalRounds(settings);
  const last = [record?.上次发送时间, record?.发送时间].map(parseDateTime).find((t) => !Number.isNaN(t));
  const nextAt = total > 1 && Number.isFinite(last) ? nextFollowUpAt(settings, round, last) : null;
  return {
    状态: nextAt === null ? (total > 1 && round >= total ? '已结束-无回复' : '已建联·等待回复') : '待跟进',
    下次跟进时间: nextAt === null ? '' : formatDateTime(nextAt),
    最后回复时间: '',
    最后客户消息: '',
  };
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
  const fr = [
    { id: 'a', 发送时间: '2026-12-14 18:38:36', 最后回复时间: '2026-12-14 18:38:38' }, // 系统提示：2 秒
    { id: 'b', 发送时间: '2026-12-14 18:38:36', 最后回复时间: '2026-12-14 18:38:30' }, // 打开对话时（早 6 秒）
    { id: 'c', 发送时间: '2026-12-14 18:38:36', 最后回复时间: '2026-12-14 18:39:00' }, // 24 秒后：真实回复
    { id: 'd', 发送时间: '2026-12-07 10:00:00', 最后回复时间: '2026-12-07 10:00:02' }, // wa-js 之前
    { id: 'e', 发送时间: '2026-12-14 18:38:36', 最后回复时间: '' },
    { id: 'f', 发送时间: '', 最后回复时间: '2026-12-14 18:38:36' },
  ];
  check('修复工具只挑出 12-08 起、10 秒以内的', findFakeReplies(fr).map((r) => r.id).join() === 'a,b', findFakeReplies(fr).map((r) => r.id));
  const fix = fakeReplyFix({ 发送时间: '2026-12-14 18:38:36', 上次发送时间: '2026-12-14 18:38:36', 跟进轮次: '1', 合作阶段: '已建联' }, s);
  check('修复：待跟进 + 从发送时间排下次跟进，清空回复，不带合作阶段', fix.状态 === '待跟进' && fix.下次跟进时间 === '2026-12-16 18:38:36' && fix.最后回复时间 === '' && fix.最后客户消息 === '' && !('合作阶段' in fix), fix);
  check('修复：只发 1 轮的设置 → 已建联·等待回复', fakeReplyFix({ 发送时间: '2026-12-14 18:38:36', 跟进轮次: '1' }, { followUpRounds: 1 }).状态 === '已建联·等待回复');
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
  const imgOnly = [{ id: 'T7', round: 2, text: '', images: ['i1', 'i2'] }];
  check('只有图片的跟进：可以选，带图片', JSON.stringify(chooseFollowUp(2, imgOnly)) === JSON.stringify({ text: '', id: 'T7', images: ['i1', 'i2'] }));
  check('只有图片的跟进：按话术 ID 去重', Boolean(chooseFollowUp(2, imgOnly, ['#话术:T7']).error) && sentKey('', 'T7') === '#话术:T7' && sentKey(' Hi  there ', 'T7') === 'Hi there');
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
  const total = 20;
  console.log(`followup.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
