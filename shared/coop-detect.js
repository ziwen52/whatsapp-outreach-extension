// 从达人发来的消息里识别：亚马逊主页链接、TikTok 视频链接、TikTok 主页链接或 @用户名、视频消息、关键词。纯函数，可在 Node 里自测。
// 只做有把握的识别；拿不准的交给人工。
import { isSystemMessage, SYSTEM_MESSAGE_TYPES } from '../content/drivers/common.js';

const VIDEO_PATTERNS = [
  /https?:\/\/(?:www\.|m\.)?tiktok\.com\/@[\w.-]+\/(?:video|photo)\/\d+[^\s]*/i,
  /https?:\/\/(?:vm|vt)\.tiktok\.com\/[A-Za-z0-9]+\/?/i,
  /https?:\/\/(?:www\.)?tiktok\.com\/t\/[A-Za-z0-9]+\/?/i,
];

/** 消息里的 TikTok 视频链接（tiktok.com/@xx/video/123、vm.tiktok.com/xx、vt.tiktok.com/xx、tiktok.com/t/xx）；没有返回空。 */
export function findTikTokVideo(text) {
  const s = String(text ?? '');
  for (const re of VIDEO_PATTERNS) {
    const m = re.exec(s);
    if (m) return m[0].replace(/[),.。，、!?！？]+$/, '');
  }
  return '';
}

// ---- 链接 ----

/** 不带 http 也算链接的短链接域名（亚马逊、TikTok）。 */
export const AMAZON_SHORT_HOSTS = Object.freeze(['a.co', 'amzn.to', 'amzn.eu', 'amzn.asia', 'amzn.com']);
export const TIKTOK_SHORT_HOSTS = Object.freeze(['vm.tiktok.com', 'vt.tiktok.com']);
const AMAZON_HOST = /^(?:[\w-]+\.)*amazon\.[a-z]{2,3}(?:\.[a-z]{2})?$/i;
const TIKTOK_HOST = /^(?:www\.|m\.)?tiktok\.com$/i;

// http(s):// 开头的；或不带 http 的 www.xxx、亚马逊 / TikTok 域名和短链接（前面不能紧挨着字母、点、@、/，避免认错邮箱和别的域名）
const LINK_RE = new RegExp(
  String.raw`https?:\/\/[^\s<>"'\u3000-\u9fff\uff00-\uffef]+` +
    String.raw`|(?<![\w.@/-])(?:www\.[^\s<>"'\u3000-\u9fff\uff00-\uffef]+` +
    String.raw`|(?:a\.co|amzn\.(?:to|eu|asia|com)|v[mt]\.tiktok\.com|(?:[\w-]+\.)?amazon\.[a-z]{2,3}(?:\.[a-z]{2})?|(?:www\.|m\.)?tiktok\.com)\/[^\s<>"'\u3000-\u9fff\uff00-\uffef]*)`,
  'gi',
);

const tidyLink = (raw) => {
  const link = raw.replace(/[),.。，、!?！？;；:：'"]+$/, '');
  return /^https?:\/\//i.test(link) ? link : `https://${link}`;
};

/** 消息里所有的链接（去掉句末标点，补上 https://，去重，按出现顺序）。 */
export function findLinks(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(LINK_RE)) {
    const link = tidyLink(m[0]);
    if (/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(link) && !out.some((x) => x.toLowerCase() === link.toLowerCase())) out.push(link);
  }
  return out;
}

/** 列里的值前缀：评论链接、拿不准的链接、商品链接。没有前缀的是主页（或我自己填的）。 */
export const REVIEW_PREFIX = '[评论] ';
export const CHECK_PREFIX = '[待核对] ';
export const PRODUCT_PREFIX = '[商品] ';
const PREFIXES = [REVIEW_PREFIX, CHECK_PREFIX, PRODUCT_PREFIX];

/** 值的前缀（没有返回空）。 */
export function prefixOf(value) {
  const v = String(value ?? '').trim();
  return PREFIXES.find((p) => v.startsWith(p.trim())) || '';
}

/** 去掉前缀，得到链接本身。 */
export function linkOf(value) {
  const v = String(value ?? '').trim();
  const p = prefixOf(v);
  return p ? v.slice(p.trim().length).trim() : v;
}

/** 值的可信程度：主页（没有前缀）3 > 评论 2 > 待核对 / 商品 1；空是 0。低的不替换高的。 */
export function linkRank(value) {
  if (!String(value ?? '').trim()) return 0;
  const p = prefixOf(value);
  return p === REVIEW_PREFIX ? 2 : p ? 1 : 3;
}

/**
 * 一条链接是什么：{ kind: 'amazon' | 'tiktok' | 'other', value（要写进列的值，other 为空） }。
 * 亚马逊：/gp/profile/、/shop/ 是主页；/gp/customer-reviews/、/review/ 加「[评论] 」；/dp/、/gp/product/ 加「[商品] 」（这三种去掉参数）；
 * 短链接和认不出类型的加「[待核对] 」。TikTok：tiktok.com/@用户名 → 「@用户名」；短链接、视频链接加「[待核对] 」。
 */
export function classifyLink(link) {
  let u;
  try {
    u = new URL(link);
  } catch {
    return { kind: 'other', value: '' };
  }
  const host = u.hostname.toLowerCase();
  const bare = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  if (AMAZON_HOST.test(host) || AMAZON_SHORT_HOSTS.includes(host.replace(/^www\./, ''))) {
    const path = u.pathname.toLowerCase();
    if (AMAZON_HOST.test(host)) {
      if (/^\/(?:gp\/profile|shop)\/[^/]+/.test(path)) return { kind: 'amazon', value: bare };
      if (/\/(?:gp\/customer-reviews|review)\/[^/]+/.test(path)) return { kind: 'amazon', value: `${REVIEW_PREFIX}${bare}` };
      if (/\/(?:dp|gp\/product)\/[^/]+/.test(path)) return { kind: 'amazon', value: `${PRODUCT_PREFIX}${bare}` };
    }
    return { kind: 'amazon', value: `${CHECK_PREFIX}${link}` };
  }
  if (TIKTOK_SHORT_HOSTS.includes(host)) return { kind: 'tiktok', value: `${CHECK_PREFIX}${link}` };
  if (TIKTOK_HOST.test(host)) {
    const m = /^\/@([\w.]{2,24})\/?$/.exec(u.pathname);
    if (m) return { kind: 'tiktok', value: `@${m[1].replace(/\.+$/, '')}` };
    if (/^\/@[\w.]{2,24}\/|^\/t\//.test(u.pathname)) return { kind: 'tiktok', value: `${CHECK_PREFIX}${link}` };
  }
  return { kind: 'other', value: '' };
}

/** 几个候选值里最可信的（同样可信取先出现的）。 */
const best = (values) => values.reduce((a, v) => (linkRank(v) > linkRank(a) ? v : a), '');

/** 消息里的亚马逊链接，返回要写进「亚马逊主页」列的值（带前缀，主页优先）；没有返回空。 */
export function findAmazonProfile(text) {
  return best(findLinks(text).map(classifyLink).filter((c) => c.kind === 'amazon').map((c) => c.value));
}

/**
 * 消息里的 TikTok 账号，返回要写进「TK 账号」列的值：主页链接或单独写的 @用户名 → 「@用户名」，短链接 / 视频链接 → 「[待核对] 链接」；没有返回空。
 * 邮箱（abc@gmail.com）不算：@ 前面必须是开头、空白或标点。
 */
export function findTikTokProfile(text) {
  const s = String(text ?? '');
  const fromLinks = findLinks(s).map(classifyLink).filter((c) => c.kind === 'tiktok').map((c) => c.value);
  const mention = /(?:^|[\s(（:：,，])@([A-Za-z0-9_.]{2,24})(?![\w@])/.exec(s);
  return best([...fromLinks, ...(mention ? [`@${mention[1].replace(/\.+$/, '')}`] : [])]);
}

/** 「亚马逊主页」列的值是不是评论链接（带「[评论] 」前缀）。 */
export function isAmazonReview(value) {
  return prefixOf(value) === REVIEW_PREFIX;
}

/** 兼容旧名字。 */
export const amazonLinkOf = linkOf;

/** 消息里除了链接和 @用户名 之外没有别的话（只是发链接；重复发时据此不再提示）。 */
export function onlyLinks(text) {
  const rest = String(text ?? '').replace(LINK_RE, ' ').replace(/@[\w.]+/g, ' ');
  return !/[\p{L}\p{N}]/u.test(rest);
}

/** wa-js 的消息类型里算「视频」的：普通视频和圆形视频消息（只看类型，不下载）。 */
export const VIDEO_MESSAGE_TYPES = Object.freeze(['video', 'ptv']);
export function isVideoMessage(type) {
  return VIDEO_MESSAGE_TYPES.includes(String(type ?? '').toLowerCase());
}

/**
 * WhatsApp 的系统消息（v0.18.1）：不是达人发的，不能当成回复。新对话打开时 WhatsApp 会插入加密提示等，
 * chat.new_message 里它们不是 fromMe。类型名由 WhatsApp 运行时提供（vendor 4.8.5 里只引用 MSG_TYPE.REVOKED / CALL_LOG，
 * 没有字符串表），所以桥接脚本先看 msg.isNotification，再按 SYSTEM_MESSAGE_TYPES（在 content/drivers/common.js）过滤。
 * ciphertext：还没解密的消息，wa-js 解密后会再发一次 chat.new_message（那一次才是真正的类型）。
 */
/** 是达人真正发的消息吗（文字、图片、视频、语音、文件、贴纸……）。type 为空时当作是（DOM 驱动等不给类型）。 */
export function isUserMessage({ type = '', isNotification = false } = {}) {
  return !isSystemMessage({ type, isNotification });
}
export { SYSTEM_MESSAGE_TYPES };

/** 关键词列表（逗号、顿号或换行分隔）。 */
export function keywordList(text) {
  return String(text ?? '')
    .split(/[,，、;；\n]/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/** 消息里出现的第一个关键词（不区分大小写；英文按整词匹配，中文按包含）；没有返回空。 */
export function findKeyword(text, keywordsText) {
  const t = String(text ?? '').toLowerCase();
  for (const k of keywordList(keywordsText)) {
    if (/^[\x00-\x7f]+$/.test(k)) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      if (new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`, 'i').test(t)) return k;
    } else if (t.includes(k)) return k;
  }
  return '';
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/coop-detect.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  let total = 0;
  const check = (name, got, want) => {
    total += 1;
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  check('完整视频链接', findTikTokVideo('done! https://www.tiktok.com/@amy.hair/video/7312345678901234567?is_from_webapp=1 check it'), 'https://www.tiktok.com/@amy.hair/video/7312345678901234567?is_from_webapp=1');
  check('vm 短链接（去掉句末标点）', findTikTokVideo('here https://vm.tiktok.com/ZMabc123/.'), 'https://vm.tiktok.com/ZMabc123/');
  check('vt / t 短链接', [findTikTokVideo('https://vt.tiktok.com/ZSxyz9/'), findTikTokVideo('https://www.tiktok.com/t/ZT8abcd/')], ['https://vt.tiktok.com/ZSxyz9/', 'https://www.tiktok.com/t/ZT8abcd/']);
  check('不是 TikTok 视频', [findTikTokVideo('https://www.youtube.com/watch?v=1'), findTikTokVideo('https://www.tiktok.com/@amy')], ['', '']);
  const kw = 'received, got it, arrived, 收到了, 到了';
  check('收货关键词', [findKeyword('I just RECEIVED it!', kw), findKeyword('it arrived today', kw), findKeyword('包裹收到了', kw)], ['received', 'arrived', '收到了']);
  check('英文整词', [findKeyword('not yet arrivedx', kw), findKeyword('forgot it', 'got it')], ['', '']);
  check('TikTok 主页链接', findTikTokProfile('my page https://www.tiktok.com/@amy.hair?lang=en'), '@amy.hair');
  check('TikTok 视频链接、短链接：待核对', [findTikTokProfile('https://www.tiktok.com/@amy.hair/video/7312345678901234567'), findTikTokProfile('vm.tiktok.com/ZMabc123/')], ['[待核对] https://www.tiktok.com/@amy.hair/video/7312345678901234567', '[待核对] https://vm.tiktok.com/ZMabc123/']);
  check('@用户名', [findTikTokProfile('my tiktok is @amy_hair.'), findTikTokProfile('@bea'), findTikTokProfile('TK：@cc.wigs')], ['@amy_hair', '@bea', '@cc.wigs']);
  check('@用户名比 TikTok 短链接可信', findTikTokProfile('https://vt.tiktok.com/ZSxyz9/ @amy_hair'), '@amy_hair');
  check('邮箱不算', [findTikTokProfile('email me amy@gmail.com'), findLinks('email me amy@amazon.com')], ['', []]);
  check('找出所有链接：补 https、去句末标点、去重、中文不算进链接', findLinks('看看 https://amazon.com/shop/amy。还有 amzn.to/3AbC!和 https://amazon.com/shop/amy 以及 www.example.com/x谢谢 vt.tiktok.com/ZS9/'), ['https://amazon.com/shop/amy', 'https://amzn.to/3AbC', 'https://www.example.com/x', 'https://vt.tiktok.com/ZS9/']);
  check('普通文字和别的域名不算链接', [findLinks('I love amazon.com'), findLinks('data.co/x'), findLinks('see you at 3.30')], [[], [], []]);
  check('亚马逊店铺 / 个人主页（去参数）', [
    findAmazonProfile('my store https://www.amazon.com/shop/amyhair?ref=x'),
    findAmazonProfile('amazon.co.uk/gp/profile/amzn1.account.AE3XYZ'),
    findAmazonProfile('https://smile.amazon.de/shop/lily_wigs.'),
  ], ['https://www.amazon.com/shop/amyhair', 'https://amazon.co.uk/gp/profile/amzn1.account.AE3XYZ', 'https://smile.amazon.de/shop/lily_wigs']);
  check('亚马逊短链接：a.co / amzn.to / amzn.eu / amzn.asia / amzn.com 都算，加待核对', [
    findAmazonProfile('https://a.co/d/9xYz123'),
    findAmazonProfile('here: amzn.eu/d/abc1!'),
    findAmazonProfile('amzn.to/3AbCdEf'),
    findAmazonProfile('https://amzn.asia/d/xyz'),
    findAmazonProfile('amzn.com/B0ABC'),
  ], ['[待核对] https://a.co/d/9xYz123', '[待核对] https://amzn.eu/d/abc1', '[待核对] https://amzn.to/3AbCdEf', '[待核对] https://amzn.asia/d/xyz', '[待核对] https://amzn.com/B0ABC']);
  check('评论链接：去参数、补 https、加前缀', [
    findAmazonProfile('my review https://amazon.com/gp/customer-reviews/R3TKUMTZ1P1K42?ref=pf_ov_at_pdctrvw_srp'),
    findAmazonProfile('www.amazon.co.uk/gp/customer-reviews/R1ABC2DEF3.'),
    findAmazonProfile('https://www.amazon.com/review/R2XYZ/ref=x'),
  ], ['[评论] https://amazon.com/gp/customer-reviews/R3TKUMTZ1P1K42', '[评论] https://www.amazon.co.uk/gp/customer-reviews/R1ABC2DEF3', '[评论] https://www.amazon.com/review/R2XYZ/ref=x']);
  check('商品链接 /dp/、/gp/product/ 也填，加「[商品] 」', [
    findAmazonProfile('https://www.amazon.com/dp/B0ABC12345?th=1'),
    findAmazonProfile('https://www.amazon.com/Some-Wig/dp/B0ABC12345/ref=sr_1_1'),
    findAmazonProfile('amazon.com/gp/product/B0XYZ'),
  ], ['[商品] https://www.amazon.com/dp/B0ABC12345', '[商品] https://www.amazon.com/Some-Wig/dp/B0ABC12345/ref=sr_1_1', '[商品] https://amazon.com/gp/product/B0XYZ']);
  check('认不出类型的亚马逊链接：待核对（保留原样）', findAmazonProfile('https://www.amazon.com/stores/page/ABC?ingress=0'), '[待核对] https://www.amazon.com/stores/page/ABC?ingress=0');
  check('同一条消息里几种都有：主页 > 评论 > 待核对 / 商品', [
    findAmazonProfile('review https://amazon.com/gp/customer-reviews/R3TK and profile https://www.amazon.com/gp/profile/amzn1.account.AE3XYZ'),
    findAmazonProfile('https://a.co/d/1 https://amazon.com/dp/B01 https://amazon.com/gp/customer-reviews/R9'),
  ], ['https://www.amazon.com/gp/profile/amzn1.account.AE3XYZ', '[评论] https://amazon.com/gp/customer-reviews/R9']);
  check('前缀和可信程度', [prefixOf('[商品] https://x.com/a'), linkOf('[待核对] https://a.co/d/1'), linkRank(''), linkRank('[商品] x'), linkRank('[待核对] x'), linkRank('[评论] x'), linkRank('https://amazon.com/shop/a'), isAmazonReview('[评论] x'), amazonLinkOf('[评论] https://amazon.com/gp/customer-reviews/R1')], ['[商品] ', 'https://a.co/d/1', 0, 1, 1, 2, 3, true, 'https://amazon.com/gp/customer-reviews/R1']);
  check('其他链接不填列', [classifyLink('https://www.instagram.com/amy').kind, classifyLink('https://www.tiktok.com/').kind], ['other', 'other']);
  check('只有链接的消息', [onlyLinks('https://amazon.com/gp/customer-reviews/R3TK?ref=x\nhttps://amazon.com/gp/customer-reviews/R3TK?ref=x'), onlyLinks('@amy_hair www.tiktok.com/@amy_hair 🙂'), onlyLinks('https://amazon.com/shop/amy when will it ship?'), onlyLinks('a.co/d/1')], [true, true, false, true]);
  check('视频消息类型', [isVideoMessage('video'), isVideoMessage('ptv'), isVideoMessage('image'), isVideoMessage('')], [true, true, false, false]);
  check('系统消息不算达人消息', ['e2e_notification', 'notification_template', 'gp2', 'ciphertext', 'call_log', 'revoked', 'protocol', 'E2E_NOTIFICATION'].map((type) => isUserMessage({ type })), [false, false, false, false, false, false, false, false]);
  check('真实消息照常（文字、图片、视频、语音、文件、空类型）', ['chat', 'image', 'video', 'ptv', 'ptt', 'document', 'sticker', ''].map((type) => isUserMessage({ type })), [true, true, true, true, true, true, true, true]);
  check('isNotification 为真的不算', isUserMessage({ type: 'chat', isNotification: true }), false);
  console.log(`coop-detect.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
