// 从达人发来的消息里识别：亚马逊主页链接、TikTok 视频链接、TikTok 主页链接或 @用户名、视频消息、关键词。纯函数，可在 Node 里自测。
// 只做有把握的识别；拿不准的交给人工。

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

/**
 * 消息里的 TikTok 账号：主页链接 tiktok.com/@用户名（不是视频链接），或单独写的 @用户名。返回「@用户名」，没有返回空。
 * 邮箱（abc@gmail.com）不算：@ 前面必须是开头、空白或标点。
 */
export function findTikTokProfile(text) {
  const s = String(text ?? '');
  const link = /https?:\/\/(?:www\.|m\.)?tiktok\.com\/@([\w.]{2,24})(?:[/?#]|\s|$)/i.exec(s);
  if (link && !/\/(?:video|photo)\//i.test(s.slice(link.index, link.index + link[0].length + 30))) return `@${link[1]}`;
  if (link) return '';
  const mention = /(?:^|[\s(（:：,，])@([A-Za-z0-9_.]{2,24})(?![\w@])/.exec(s);
  return mention ? `@${mention[1].replace(/\.+$/, '')}` : '';
}

const AMAZON_PATTERNS = [
  // 店铺页 amazon.com/shop/xxx、个人主页 amazon.com/gp/profile/amzn1.account.xxx（各国站点：amazon.co.uk、amazon.com.mx …）
  /(?:https?:\/\/)?(?:www\.|smile\.|m\.)?amazon\.[a-z]{2,3}(?:\.[a-z]{2})?\/(?:shop\/[\w.~-]+|gp\/profile\/[\w.~-]+)/i,
  // 短链接 amzn.to/xxx
  /(?:https?:\/\/)?amzn\.to\/[A-Za-z0-9]+/i,
];

/** 消息里的亚马逊主页链接（店铺 /shop/、个人主页 /gp/profile/、短链接 amzn.to）；没有返回空。去掉链接后面的参数和句末标点，补上 https://。 */
export function findAmazonProfile(text) {
  const s = String(text ?? '');
  for (const re of AMAZON_PATTERNS) {
    const m = re.exec(s);
    if (m) {
      const link = m[0].replace(/[),.。，、!?！？]+$/, '');
      return /^https?:\/\//i.test(link) ? link : `https://${link}`;
    }
  }
  return '';
}

/** wa-js 的消息类型里算「视频」的：普通视频和圆形视频消息（只看类型，不下载）。 */
export const VIDEO_MESSAGE_TYPES = Object.freeze(['video', 'ptv']);
export function isVideoMessage(type) {
  return VIDEO_MESSAGE_TYPES.includes(String(type ?? '').toLowerCase());
}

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
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  check('完整视频链接', findTikTokVideo('done! https://www.tiktok.com/@amy.hair/video/7312345678901234567?is_from_webapp=1 check it'), 'https://www.tiktok.com/@amy.hair/video/7312345678901234567?is_from_webapp=1');
  check('vm 短链接（去掉句末标点）', findTikTokVideo('here https://vm.tiktok.com/ZMabc123/.'), 'https://vm.tiktok.com/ZMabc123/');
  check('vt / t 短链接', [findTikTokVideo('https://vt.tiktok.com/ZSxyz9/'), findTikTokVideo('https://www.tiktok.com/t/ZT8abcd/')], ['https://vt.tiktok.com/ZSxyz9/', 'https://www.tiktok.com/t/ZT8abcd/']);
  check('不是 TikTok 视频', [findTikTokVideo('https://www.youtube.com/watch?v=1'), findTikTokVideo('https://www.tiktok.com/@amy')], ['', '']);
  check('主页链接', findTikTokProfile('my page https://www.tiktok.com/@amy.hair?lang=en'), '@amy.hair');
  check('视频链接不当主页', findTikTokProfile('https://www.tiktok.com/@amy.hair/video/7312345678901234567'), '');
  check('@用户名', [findTikTokProfile('my tiktok is @amy_hair.'), findTikTokProfile('@bea'), findTikTokProfile('TK：@cc.wigs')], ['@amy_hair', '@bea', '@cc.wigs']);
  check('邮箱不算', findTikTokProfile('email me amy@gmail.com'), '');
  const kw = 'received, got it, arrived, 收到了, 到了';
  check('收货关键词', [findKeyword('I just RECEIVED it!', kw), findKeyword('it arrived today', kw), findKeyword('包裹收到了', kw)], ['received', 'arrived', '收到了']);
  check('英文整词', [findKeyword('not yet arrivedx', kw), findKeyword('forgot it', 'got it')], ['', '']);
  check('亚马逊店铺 / 个人主页', [
    findAmazonProfile('my store https://www.amazon.com/shop/amyhair?ref_=cm_sw_r_cp. thanks'),
    findAmazonProfile('amazon.co.uk/shop/bea-wigs'),
    findAmazonProfile('https://www.amazon.com/gp/profile/amzn1.account.AE3XYZ123/ref=cm_cr'),
  ], ['https://www.amazon.com/shop/amyhair', 'https://amazon.co.uk/shop/bea-wigs', 'https://www.amazon.com/gp/profile/amzn1.account.AE3XYZ123']);
  check('亚马逊短链接', findAmazonProfile('here: https://amzn.to/3AbCdEf!'), 'https://amzn.to/3AbCdEf');
  check('不是亚马逊主页', [findAmazonProfile('https://www.amazon.com/dp/B0ABC12345'), findAmazonProfile('I love amazon.com')], ['', '']);
  check('视频消息类型', [isVideoMessage('video'), isVideoMessage('ptv'), isVideoMessage('image'), isVideoMessage('')], [true, true, false, false]);
  const total = 14;
  console.log(`coop-detect.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
