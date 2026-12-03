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

// ---- 话术 ID ----
// 每条开场白和跟进话术都有稳定的 ID（T1、T2……），用于发送日志和话术统计：
// - 编辑文字不改 ID；删除后 ID 不再复用（templateSeq 只增不减）。
// - 设置里存 openers: [{ id, text }]、followUpGroups: 第 2~5 轮各一组 [{ id, text }]、templateSeq: 下一个编号；
//   同时保存拼接好的 templates / followUpTemplates 文字，发送逻辑照旧使用它们（顺序一致）。
// - 停用的话术 { disabled: true }：保留在列表里（统计照旧），但不拼进文字，所以不会被随机选中。
// - 旧版本只有文字：按顺序分配 T1、T2……（开场白在前，然后第 2~5 轮），结果是确定的，迁移前后一致。

/** 记录自带「话术模板」列时的话术 ID。 */
export const ROW_TEMPLATE_ID = '记录自带';
export const FOLLOW_UP_GROUPS = 4; // 第 2~5 轮

const cleanItems = (list) =>
  (Array.isArray(list) ? list : [])
    .map((it) => ({ id: String(it?.id || ''), text: String(it?.text ?? '').trim(), ...(it?.disabled ? { disabled: true } : {}) }))
    .filter((it) => it.id && it.text);

/** 没有停用的话术。 */
export const enabledItems = (list) => cleanItems(list).filter((it) => !it.disabled);

/** 读出话术库：{ openers, groups, seq }。旧数据没有 ID 时按顺序分配。 */
export function templateLibrary(settings = {}) {
  if (Array.isArray(settings.openers)) {
    const groups = Array.from({ length: FOLLOW_UP_GROUPS }, (_, i) => cleanItems(settings.followUpGroups?.[i]));
    const all = [...cleanItems(settings.openers), ...groups.flat()];
    const maxNo = Math.max(0, ...all.map((it) => Number(it.id.replace(/^T/, '')) || 0));
    return { openers: cleanItems(settings.openers), groups, seq: Math.max(Number(settings.templateSeq) || 1, maxNo + 1) };
  }
  let seq = 1;
  const assign = (text) => splitTemplates(text).map((t) => ({ id: `T${seq++}`, text: t }));
  const openers = assign(settings.templates);
  const groups = Array.from({ length: FOLLOW_UP_GROUPS }, (_, i) => assign(settings.followUpTemplates?.[i]));
  return { openers, groups, seq };
}

/** 话术库 → 要保存的设置（含拼接好的文字，只拼启用的）。 */
export function libraryToSettings(lib) {
  const join = (items) => enabledItems(items).map((it) => it.text).join('\n---\n');
  const groups = Array.from({ length: FOLLOW_UP_GROUPS }, (_, i) => cleanItems(lib.groups?.[i]));
  return {
    openers: cleanItems(lib.openers),
    followUpGroups: groups,
    templateSeq: lib.seq,
    templates: join(lib.openers),
    followUpTemplates: groups.map(join),
  };
}

/** 一条话术里不能有单独一行 ---（那是分隔符）。 */
export function hasSeparatorLine(text) {
  return String(text ?? '').split(/\r?\n/).some((line) => line.trim() === '---');
}

const sameText = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();

/**
 * 实际发出的文字是哪条话术：记录自带「话术模板」→ ROW_TEMPLATE_ID；否则按变量替换后的文字对照开场白和跟进话术。
 * 对不上（例如话术后来被改过）返回空字符串。
 */
export function findTemplateId(record, sentText, settings = {}) {
  if (!String(sentText ?? '').trim()) return '';
  const opts = { defaultName: settings.defaultName || '' };
  const own = String(record?.话术模板 ?? '').trim();
  if (own && splitTemplates(own).some((t) => sameText(renderTemplate(t, record, opts), sentText))) return ROW_TEMPLATE_ID;
  const lib = templateLibrary(settings);
  const hit = [...lib.openers, ...lib.groups.flat()].find((it) => sameText(renderTemplate(it.text, record, opts), sentText));
  return hit?.id || '';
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
  // 话术 ID
  const old = { templates: 'A {客户名}\n---\nB', followUpTemplates: ['C', '', 'D\n---\nE', ''] };
  const lib = templateLibrary(old);
  check('旧数据按顺序分配 ID', [lib.openers.map((x) => x.id), lib.groups.map((g) => g.map((x) => x.id)), lib.seq], [['T1', 'T2'], [['T3'], [], ['T4', 'T5'], []], 6]);
  const saved = libraryToSettings(lib);
  check('保存后文字一致', [saved.templates, saved.followUpTemplates], ['A {客户名}\n---\nB', ['C', '', 'D\n---\nE', '']]);
  // 编辑 T1、删除 T2、新增一条：T1 不变，新条目用 T6（T2 不复用）
  const edited = libraryToSettings({ ...lib, openers: [{ id: 'T1', text: 'A2 {客户名}' }, { id: `T${lib.seq}`, text: 'F' }], seq: lib.seq + 1 });
  const lib2 = templateLibrary(edited);
  check('编辑不改 ID、删除不复用', [lib2.openers.map((x) => x.id), lib2.seq], [['T1', 'T6'], 7]);
  check('按发出的文字找话术 ID', findTemplateId(rec, 'A2 张三', edited), 'T1');
  check('跟进话术 ID', findTemplateId(rec, 'E', edited), 'T5');
  check('记录自带模板', findTemplateId({ ...rec, 话术模板: '专属 {公司}' }, '专属 某某贸易', edited), ROW_TEMPLATE_ID);
  check('对不上 → 空', findTemplateId(rec, '别的话', edited), '');
  // 停用：保留在列表里、ID 还能查到，但不拼进文字
  const off = libraryToSettings({ openers: [{ id: 'T1', text: 'A' }, { id: 'T2', text: 'B {客户名}', disabled: true }], groups: [[{ id: 'T3', text: 'C', disabled: true }, { id: 'T4', text: 'D' }]], seq: 5 });
  check('停用的不参与随机', [off.templates, off.followUpTemplates[0], templateLibrary(off).openers.map((x) => Boolean(x.disabled))], ['A', 'D', [false, true]]);
  check('停用的话术仍能按文字找到 ID（统计保留）', findTemplateId(rec, 'B 张三', off), 'T2');
  check('分隔行检测', [hasSeparatorLine('a\n ---\nb'), hasSeparatorLine('a --- b')], [true, false]);
  const total = 21;
  console.log(`template.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
