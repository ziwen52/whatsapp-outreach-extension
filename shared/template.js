// 开场白模板：
// - 一段文字里可以写多条开场白，用单独一行 --- 分隔，发送时随机选一条。
// - 变量写成 {列名}，例如 {客户名}、{公司}、{国家}；可以用数据表的任意列名。
// - {客户名} 为空时使用设置里的「默认称呼」；其他变量为空时替换成空字符串。
// - 不认识的 {xxx} 原样保留，方便发现写错的变量名。
import { COLUMNS } from '../datasource/schema.js';

/** 按单独一行的 --- 拆分成多条模板，去掉首尾空白和空条目。 */
export function splitTemplates(text) {
  const list = [];
  let current = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.trim() === '---') {
      list.push(current.join('\n'));
      current = [];
    } else {
      current.push(line);
    }
  }
  list.push(current.join('\n'));
  return list.map((s) => s.trim()).filter(Boolean);
}

/** 把 {变量} 替换成记录里的值。 */
export function renderTemplate(template, record, { defaultName = '' } = {}) {
  return String(template ?? '').replace(/\{([^{}\n]+)\}/g, (whole, rawKey) => {
    const key = rawKey.trim();
    if (!COLUMNS.includes(key)) return whole;
    const value = String(record?.[key] ?? '').trim();
    if (value) return value;
    return key === '客户名' ? defaultName : '';
  });
}

/**
 * 为一条记录选出打招呼语（开场白）：
 * - 记录的「话术模板」列不为空时优先用它（多条时随机选一条）；
 * - 否则用设置里的模板：greetingIndex ≥ 0 时用侧边栏选定的那一条，-1（默认）或超出范围时随机选一条。
 * 再替换变量。没有可用模板时返回空字符串。
 */
export function chooseOpening(record, { templates = '', defaultName = '', greetingIndex = -1 } = {}, random = Math.random) {
  const own = String(record?.话术模板 ?? '').trim();
  const list = splitTemplates(own || templates);
  if (!list.length) return '';
  const index = Number(greetingIndex);
  const fixed = !own && Number.isInteger(index) && index >= 0 && index < list.length;
  const picked = fixed ? list[index] : list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  return renderTemplate(picked, record, { defaultName }).trim();
}

/** 这条记录所有可能的开场白（用于断点续发时核对聊天记录里是否已经发过）。 */
export function allOpenings(record, { templates = '', defaultName = '' } = {}) {
  const own = String(record?.话术模板 ?? '').trim();
  return splitTemplates(own || templates)
    .map((t) => renderTemplate(t, record, { defaultName }).trim())
    .filter(Boolean);
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/template.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  const rec = { 客户名: '张三', 公司: '某某贸易', 国家: '', 话术模板: '' };
  check('拆分', splitTemplates('你好 {客户名}\n---\n\n第二条\n第二行\n  ---  \n'), ['你好 {客户名}', '第二条\n第二行']);
  check('行内的 --- 不拆分', splitTemplates('a --- b'), ['a --- b']);
  check('替换', renderTemplate('{客户名}您好，我是 {公司 } 的', rec), '张三您好，我是 某某贸易 的');
  check('客户名为空用默认称呼', renderTemplate('Hi {客户名},', { 客户名: ' ' }, { defaultName: 'there' }), 'Hi there,');
  check('其他变量为空', renderTemplate('来自{国家}的朋友', rec), '来自的朋友');
  check('未知变量保留', renderTemplate('{名字} {客户名}', rec), '{名字} 张三');
  check('随机选择', chooseOpening(rec, { templates: 'A\n---\nB {客户名}' }, () => 0.99), 'B 张三');
  check('记录自带模板优先', chooseOpening({ ...rec, 话术模板: '专属 {公司}' }, { templates: 'A' }), '专属 某某贸易');
  check('无模板', chooseOpening(rec, { templates: ' \n---\n ' }), '');
  check('选定第 1 条', chooseOpening(rec, { templates: 'A {客户名}\n---\nB', greetingIndex: 0 }, () => 0.99), 'A 张三');
  check('选定的序号超出范围 → 随机', chooseOpening(rec, { templates: 'A\n---\nB', greetingIndex: 5 }, () => 0.99), 'B');
  const total = 11;
  console.log(`template.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
