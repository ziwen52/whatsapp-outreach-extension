// 自动回复话术：规则解析、批量导入、关键词匹配（纯函数，可在 Node 里自测）。
//
// 规则：{ id, keywords: '价格, price', reply: '回复内容', enabled: true }
// - 关键词可以有多个，用英文或中文逗号分隔，不区分大小写；消息里包含任意一个关键词即命中。
// - 按列表顺序匹配，命中第一条启用的规则。
// 兜底话术：客户第一次回复、且没有命中任何规则时使用（可选）。

export const FALLBACK_RULE_ID = '__fallback__';

/** 把关键词字符串拆成小写数组。 */
export function splitKeywords(keywords) {
  return String(keywords ?? '')
    .split(/[,，、]/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/** 生成规则 id（与关键词无关，修改关键词后仍算同一条规则）。 */
export function newRuleId() {
  return `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 批量导入：每行「关键词 → 回复内容」，箭头可以是 →、->、=>。
 * 回复内容里写 \n 表示换行。返回 { rules, errors: [行号说明] }。
 */
export function parseRulesText(text) {
  const rules = [];
  const errors = [];
  String(text ?? '')
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (!line.trim()) return;
      const m = /^(.*?)\s*(?:→|->|=>)\s*(.*)$/.exec(line);
      if (!m || !splitKeywords(m[1]).length || !m[2].trim()) {
        errors.push(`第 ${i + 1} 行格式不对：${line.trim().slice(0, 40)}`);
        return;
      }
      rules.push({ id: newRuleId(), keywords: m[1].trim(), reply: m[2].trim().replace(/\\n/g, '\n'), enabled: true });
    });
  return { rules, errors };
}

/** 找出命中的第一条启用规则；没有返回 null。 */
export function matchRule(text, rules) {
  const t = String(text ?? '').toLowerCase();
  if (!t.trim()) return null;
  for (const rule of rules || []) {
    if (!rule?.enabled || !String(rule.reply ?? '').trim()) continue;
    if (splitKeywords(rule.keywords).some((k) => t.includes(k))) return rule;
  }
  return null;
}

/**
 * 决定是否自动回复（不含等待和发送）。
 * contact：这位客户的自动回复记录 { firstReplyAt, rules: { ruleId: 时间 } }，第一次回复时为 null。
 * 返回 { rule, text } 或 { skip: 原因 }。
 */
export function decideReply({ text, rules, fallback, contact }) {
  const rule = matchRule(text, rules);
  if (rule) {
    if (contact?.rules?.[rule.id]) return { skip: `规则「${rule.keywords}」已对该客户回复过` };
    return { rule, text: rule.reply.trim() };
  }
  const isFirst = !contact?.firstReplyAt;
  if (fallback?.enabled && String(fallback.text ?? '').trim() && isFirst) {
    if (contact?.rules?.[FALLBACK_RULE_ID]) return { skip: '兜底话术已回复过' };
    return { rule: { id: FALLBACK_RULE_ID, keywords: '（兜底话术）' }, text: fallback.text.trim() };
  }
  return { skip: '没有命中任何规则' };
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/replies.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const rules = [
    { id: 'a', keywords: 'Price, 价格，报价', reply: '我们的价格是……', enabled: true },
    { id: 'b', keywords: 'catalog', reply: '这是产品目录', enabled: false },
    { id: 'c', keywords: 'sample', reply: '可以寄样品', enabled: true },
  ];
  check('拆分关键词（中英文逗号）', JSON.stringify(splitKeywords('Price, 价格，报价、 MOQ')) === '["price","价格","报价","moq"]');
  check('不区分大小写', matchRule('What is the PRICE?', rules)?.id === 'a');
  check('中文关键词', matchRule('请问报价多少', rules)?.id === 'a');
  check('关闭的规则不匹配', matchRule('send me your catalog', rules) === null);
  check('按顺序取第一条', matchRule('price and sample', rules)?.id === 'a');
  const parsed = parseRulesText('price, 价格 → 我们的价格是 10 美元\\n欢迎咨询\n\nsample -> 可以寄样品\n坏行没有箭头\n空回复 → ');
  check('批量导入', parsed.rules.length === 2 && parsed.rules[0].reply === '我们的价格是 10 美元\n欢迎咨询' && parsed.errors.length === 2, parsed);
  const fb = { enabled: true, text: '您好，稍后回复您' };
  check('命中规则', decideReply({ text: 'price?', rules, fallback: fb, contact: null }).rule?.id === 'a');
  check('同一规则只回复一次', decideReply({ text: 'price?', rules, fallback: fb, contact: { firstReplyAt: 1, rules: { a: 1 } } }).skip);
  check('首次回复用兜底', decideReply({ text: 'hello', rules, fallback: fb, contact: null }).rule?.id === FALLBACK_RULE_ID);
  check('非首次不用兜底', decideReply({ text: 'hello', rules, fallback: fb, contact: { firstReplyAt: 1, rules: {} } }).skip);
  check('兜底关闭', decideReply({ text: 'hello', rules, fallback: { enabled: false, text: 'x' }, contact: null }).skip);
  const total = 11;
  console.log(`replies.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
