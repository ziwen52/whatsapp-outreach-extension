// 手机号清洗与校验。
// 清洗：去掉空格、横杠、括号、点、斜杠，以及从网页复制带进来的隐藏字符；全角数字转半角；去掉开头的 + 和 00。
// 默认国家区号：号码没写国家区号（不以 + 或 00 开头，且不超过 10 位）时自动加上，开头的 0 去掉。
//   例如默认区号 1（美国）：(415) 555-2671 → 14155552671；+1 415 555 2671、14155552671 保持不变。
// 校验：清洗后必须是 8~15 位纯数字。

export const PHONE_MIN_DIGITS = 8;
export const PHONE_MAX_DIGITS = 15;
const LOCAL_MAX_DIGITS = 10; // 不超过这么多位、又没写国家区号的号码，视为本国号码

// 零宽字符、方向控制字符（从网页、Excel、飞书复制号码时常带进来）、BOM
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g;

function toHalfWidthDigits(s) {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/** 只做格式清理（不加区号）：返回 { digits, international: 是否写了 + 或 00 } */
function stripPhone(raw) {
  let s = toHalfWidthDigits(String(raw ?? '').replace(INVISIBLE, ''));
  s = s.replace(/^\s*tel:/i, '');
  // \s 已包含普通空格、Tab、不换行空格、全角空格；另外去掉各种横杠、中英文括号、点、斜杠
  s = s.replace(/[\s\-‐‑‒–—―－()（）.．/／]/g, '');
  let international = false;
  if (/^[+＋]/.test(s)) {
    s = s.slice(1);
    international = true;
  } else if (s.startsWith('00')) {
    s = s.slice(2);
    international = true;
  }
  return { digits: s, international };
}

export function cleanPhone(raw, options) {
  return normalizePhone(raw, options).phone;
}

/** 返回不合格原因；合格时返回空字符串。 */
export function validatePhone(phone) {
  if (!phone) return '号码为空';
  if (!/^\d+$/.test(phone)) return '号码含有非数字字符';
  if (phone.length < PHONE_MIN_DIGITS || phone.length > PHONE_MAX_DIGITS) {
    return `号码位数不对（应为 ${PHONE_MIN_DIGITS}~${PHONE_MAX_DIGITS} 位，实际 ${phone.length} 位）`;
  }
  return '';
}

/**
 * 清洗并校验：{ phone: 清洗后的号码（含国家区号）, valid, reason: 不合格原因, addedCountryCode: 是否自动加了区号 }
 * defaultCountryCode：默认国家区号（例如 '1'），为空时不自动加。
 */
export function normalizePhone(raw, { defaultCountryCode = '' } = {}) {
  const { digits, international } = stripPhone(raw);
  const code = String(defaultCountryCode ?? '').replace(/\D/g, '');
  let phone = digits;
  let addedCountryCode = false;
  if (code && !international && /^\d+$/.test(digits) && digits.length <= LOCAL_MAX_DIGITS) {
    const national = digits.replace(/^0+/, '');
    if (national) {
      phone = code + national;
      addedCountryCode = true;
    }
  }
  const reason = validatePhone(phone);
  return { phone, valid: !reason, reason, addedCountryCode };
}

/**
 * 从页面、消息里拿到的号码：必须已经是纯数字字符串（8~15 位），否则当作「没识别到号码」返回空。
 * 不做清洗、不加区号：用来挡住 { phone, via } 这类对象、「[object Object]」、带 @ 的对话 ID 等错误值，避免写进数据表。
 */
export function asPhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const s = String(value).trim();
  return new RegExp(`^\\d{${PHONE_MIN_DIGITS},${PHONE_MAX_DIGITS}}$`).test(s) ? s : '';
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/phone.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const US = { defaultCountryCode: '1' };
  const cases = [
    ['+86 138-0013-8000', {}, '8613800138000', true],
    ['0086 (138) 0013 8000', {}, '8613800138000', true],
    ['＋1 (415) 555-2671', {}, '14155552671', true],
    ['00 44 20 7946 0958', {}, '442079460958', true],
    ['（852）9123　4567', {}, '85291234567', true],
    ['12345678', {}, '12345678', true],
    ['123456789012345', {}, '123456789012345', true],
    ['1234567', {}, '1234567', false],
    ['1234567890123456', {}, '1234567890123456', false],
    ['138abc00000', {}, '138abc00000', false],
    ['', {}, '', false],
    ['   ', {}, '', false],
    // 美国号码与默认区号
    ['(415) 555-2671', US, '14155552671', true],
    ['415.555.2671', US, '14155552671', true],
    ['4155552671', US, '14155552671', true],
    ['14155552671', US, '14155552671', true],
    ['+1 415-555-2671', US, '14155552671', true],
    ['1-415-555-2671', US, '14155552671', true],
    ['+86 138 0013 8000', US, '8613800138000', true],
    ['‪+1 (415) 555‑2671‬', US, '14155552671', true],
    ['４１５５５５２６７１', US, '14155552671', true],
    ['tel:+14155552671', US, '14155552671', true],
    ['(415) 555-2671', {}, '4155552671', true],
  ];
  const failures = [];
  for (const [input, options, wantPhone, wantValid] of cases) {
    const got = normalizePhone(input, options);
    if (got.phone !== wantPhone || got.valid !== wantValid) {
      failures.push({ input, options, want: { phone: wantPhone, valid: wantValid }, got });
    }
  }
  const asPhoneCases = [
    ['15550001234', '15550001234'],
    [15550001234, '15550001234'],
    [' 15550001234 ', '15550001234'],
    [{ phone: '15550001234', via: 'c.us' }, ''],
    ['[object Object]', ''],
    ['193600000000001@lid', ''],
    ['+15550001234', ''],
    ['1234567', ''],
    [null, ''],
    [undefined, ''],
  ];
  for (const [input, want] of asPhoneCases) {
    const got = asPhone(input);
    if (got !== want) failures.push({ input: String(input), want, got, fn: 'asPhone' });
  }
  const total = cases.length + asPhoneCases.length;
  const passed = total - failures.length;
  console.log(`phone.js 自测：通过 ${passed}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed, failed: failures.length, failures };
}
