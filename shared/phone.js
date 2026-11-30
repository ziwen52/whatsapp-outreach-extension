// 手机号清洗与校验。
// 清洗：去掉空格、横杠、括号，以及开头的 + 和 00。
// 校验：清洗后必须是 8~15 位纯数字。

export const PHONE_MIN_DIGITS = 8;
export const PHONE_MAX_DIGITS = 15;

export function cleanPhone(raw) {
  let s = raw == null ? '' : String(raw);
  // \s 已包含普通空格、Tab、不换行空格、全角空格；另外去掉各种横杠和中英文括号。
  s = s.replace(/[\s\-‐‑–—－()（）]/g, '');
  s = s.replace(/^[+＋]/, '');
  if (s.startsWith('00')) s = s.slice(2);
  return s;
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

/** 清洗并校验：{ phone: 清洗后的号码, valid: 是否合格, reason: 不合格原因 } */
export function normalizePhone(raw) {
  const phone = cleanPhone(raw);
  const reason = validatePhone(phone);
  return { phone, valid: !reason, reason };
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/phone.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const cases = [
    ['+86 138-0013-8000', '8613800138000', true],
    ['0086 (138) 0013 8000', '8613800138000', true],
    ['＋1 (415) 555-2671', '14155552671', true],
    ['00 44 20 7946 0958', '442079460958', true],
    ['（852）9123　4567', '85291234567', true],
    ['12345678', '12345678', true],
    ['123456789012345', '123456789012345', true],
    ['1234567', '1234567', false],
    ['1234567890123456', '1234567890123456', false],
    ['138abc00000', '138abc00000', false],
    ['', '', false],
    ['   ', '', false],
  ];
  const failures = [];
  for (const [input, wantPhone, wantValid] of cases) {
    const got = normalizePhone(input);
    if (got.phone !== wantPhone || got.valid !== wantValid) {
      failures.push({ input, want: { phone: wantPhone, valid: wantValid }, got });
    }
  }
  const passed = cases.length - failures.length;
  console.log(`phone.js 自测：通过 ${passed}/${cases.length}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed, failed: failures.length, failures };
}
