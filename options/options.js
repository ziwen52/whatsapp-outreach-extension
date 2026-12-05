// 设置页：数据源、发送驱动、开场白模板、默认称呼、自动回复话术库、发送节奏。
import { DATA_SOURCE_OPTIONS, tagOptions, INTENT_UNKNOWN } from '../datasource/index.js';
import * as feishu from '../datasource/feishu-sheet.js';
import { getSettings, saveSettings } from '../shared/storage.js';
import { splitTemplates, templateLibrary, libraryToSettings, enabledItems, ROW_TEMPLATE_ID } from '../shared/template.js';
import { listEvents, templateStats, describeStat, dayKey } from '../shared/events.js';
import { createLogger, installGlobalErrorHandlers } from '../shared/logger.js';

const log = createLogger('设置');
installGlobalErrorHandlers('设置');
import { parseRulesText, newRuleId, splitKeywords } from '../shared/replies.js';
import { getBlacklist, setBlacklistPhones } from '../shared/blacklist.js';
import { totalRounds, UNIT_LABEL } from '../shared/followup.js';
import { normalizePhone } from '../shared/phone.js';

const $ = (id) => document.getElementById(id);
const container = $('dataSourceOptions');
const defaultNameEl = $('defaultName');

// ---------- 飞书电子表格 ----------

function feishuForm() {
  return {
    feishuAppId: $('feishuAppId').value.trim(),
    feishuAppSecret: $('feishuAppSecret').value.trim(),
    feishuSheetUrl: $('feishuSheetUrl').value.trim(),
  };
}

function updateFeishuVisibility() {
  const checked = container.querySelector('input[name="dataSource"]:checked');
  $('feishuBox').hidden = checked?.value !== 'feishu-sheet' && !$('feishuAppId').value && !$('feishuSheetUrl').value;
}

function showParsedUrl() {
  const url = $('feishuSheetUrl').value.trim();
  const el = $('feishuParsed');
  if (!url) {
    el.textContent = '';
    return;
  }
  try {
    const { kind, token, sheetId } = feishu.parseSheetUrl(url);
    const sheetText = `工作表：${sheetId || '（链接里没有 sheet=，使用第一个工作表）'}`;
    el.textContent =
      kind === 'wiki'
        ? `知识库链接（节点 ${token}），测试连接时会自动换成表格。${sheetText}`
        : `表格 token：${token}　${sheetText}`;
    el.style.color = '';
  } catch (err) {
    el.textContent = err.message;
    el.style.color = '#c0392b';
  }
}

function showFeishuResult(text, ok) {
  const el = $('feishuResult');
  el.hidden = false;
  el.textContent = text;
  el.className = `result ${ok ? 'ok' : 'bad'}`;
}

async function runFeishuTool(button, label, fn) {
  const buttons = ['btnFeishuTest', 'btnFeishuTestWrite', 'btnFeishuMigrate'].map($);
  buttons.forEach((b) => (b.disabled = true));
  showFeishuResult(`${label}中……`, true);
  try {
    showFeishuResult(await fn(feishuForm()), true);
  } catch (err) {
    showFeishuResult(`${label}失败：${err.message}`, false);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

$('feishuSheetUrl').addEventListener('input', showParsedUrl);
$('btnShowSecret').addEventListener('click', () => {
  const input = $('feishuAppSecret');
  input.type = input.type === 'password' ? 'text' : 'password';
  $('btnShowSecret').textContent = input.type === 'password' ? '显示' : '隐藏';
});
$('btnFeishuTest').addEventListener('click', () =>
  runFeishuTool($('btnFeishuTest'), '测试连接', async (form) => {
    const r = await feishu.testConnection(form);
    return (
      `连接成功${r.fromWiki ? '（知识库链接）' : ''}：工作表「${r.title}」（${r.sheetId}），共 ${r.total} 行数据，未建联 ${r.pending} 行。` +
      (r.firstPhones.length ? `\n前 ${r.firstPhones.length} 个未建联号码：${r.firstPhones.join('、')}` : '') +
      (r.missingColumns?.length ? `\n表格里没有这些可选列（不影响使用，相应内容不会写入）：${r.missingColumns.join('、')}` : '')
    );
  }),
);
$('btnFeishuTestWrite').addEventListener('click', () =>
  runFeishuTool($('btnFeishuTestWrite'), '测试写入', async (form) => {
    const r = await feishu.testWrite(form);
    return `写入成功：第 ${r.row} 行（${r.phone}）的「${r.column}」已改为「${r.value}」。请到飞书表格里确认。`;
  }),
);
$('btnFeishuMigrate').addEventListener('click', () => {
  if (!confirm('把本地数据表的全部记录追加到飞书表格末尾？表格里已有的号码会跳过，本地数据不会删除。')) return;
  runFeishuTool($('btnFeishuMigrate'), '迁移', async (form) => {
    const r = await feishu.migrateFromLocal(form);
    return `迁移完成：本地共 ${r.total} 条，新增到飞书 ${r.added} 条，跳过 ${r.skipped} 条（号码已在表格里或为空）。`;
  });
});

// ---------- 自动跟进 ----------

/** 第 2~5 轮：等待时间 + 话术组。 */
function buildRoundRows(settings) {
  const box = $('followUpRounds2');
  box.replaceChildren();
  for (let round = 2; round <= 5; round += 1) {
    const w = (settings.followUpWaits || [])[round - 2] || { value: 72, unit: 'hour' };
    const div = document.createElement('div');
    div.className = 'round';
    div.dataset.round = String(round);
    const h = document.createElement('h4');
    h.textContent = `第 ${round} 轮（第 ${round - 1} 轮发出后没有回复时发送）`;
    const wait = document.createElement('div');
    wait.className = 'wait';
    const value = document.createElement('input');
    value.type = 'number';
    value.min = '1';
    value.step = '1';
    value.className = 'wait-value';
    value.value = w.value;
    const unit = document.createElement('select');
    unit.className = 'wait-unit';
    for (const [k, label] of Object.entries(UNIT_LABEL)) unit.append(new Option(k === 'minute' ? `${label}（测试用）` : label, k));
    unit.value = w.unit in UNIT_LABEL ? w.unit : 'hour';
    wait.append(`第 ${round - 1} 轮发出后等待`, value, unit);
    const list = document.createElement('div');
    list.className = 'tpl-list round-templates';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'add-tpl';
    add.textContent = `+ 添加一条第 ${round} 轮话术`;
    const placeholder = `第 ${round} 轮的跟进话术，支持 {客户名} 等变量；多条随机选一条`;
    add.addEventListener('click', () => addTemplateItem(list, null, placeholder, true));
    fillTemplateList(list, library.groups[round - 2] || [], placeholder, round);
    div.append(h, wait, list, add);
    box.append(div);
  }
  updateRoundVisibility();
}

function updateRoundVisibility() {
  const rounds = Number($('followUpRounds').value);
  for (const div of $('followUpRounds2').children) div.hidden = Number(div.dataset.round) > rounds;
}

/** 读取跟进设置；显示中的轮次必须有话术和等待时间。 */
function readFollowUp() {
  const rounds = Number($('followUpRounds').value);
  const waits = [];
  const groups = [];
  for (const div of $('followUpRounds2').children) {
    const round = Number(div.dataset.round);
    const value = Number(div.querySelector('.wait-value').value);
    const unit = div.querySelector('.wait-unit').value;
    const items = readTemplateList(div.querySelector('.round-templates'));
    if (round <= rounds) {
      if (!(value > 0)) return { error: `第 ${round - 1}→${round} 轮的等待时间要大于 0。` };
      if (!items.length) return { error: `第 ${round} 轮的跟进话术还没有填写。` };
      if (!items.some((it) => !it.disabled)) return { error: `第 ${round} 轮的跟进话术全部停用了，至少要启用一条。` };
    }
    waits.push({ value: value > 0 ? value : 72, unit });
    groups.push(items);
  }
  return {
    groups,
    values: {
      followUpRounds: rounds,
      followUpWaits: waits,
      followUpPriority: document.querySelector('input[name="followUpPriority"]:checked')?.value || 'followup',
      refusalKeywords: $('refusalKeywords').value.trim(),
    },
  };
}

$('followUpRounds').addEventListener('change', updateRoundVisibility);

// ---------- 话术库 ----------

const rulesBody = $('rulesBody');

function addRuleRow(rule) {
  const tr = document.createElement('tr');
  tr.dataset.id = rule.id || newRuleId();
  const tdOn = document.createElement('td');
  const on = document.createElement('input');
  on.type = 'checkbox';
  on.className = 'rule-enabled';
  on.checked = rule.enabled !== false;
  tdOn.append(on);
  const tdKw = document.createElement('td');
  const kw = document.createElement('input');
  kw.type = 'text';
  kw.className = 'rule-keywords';
  kw.placeholder = '价格, price';
  kw.value = rule.keywords || '';
  tdKw.append(kw);
  const tdReply = document.createElement('td');
  const reply = document.createElement('textarea');
  reply.className = 'rule-reply';
  reply.placeholder = '回复内容';
  reply.value = rule.reply || '';
  tdReply.append(reply);
  const tdDel = document.createElement('td');
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'remove';
  del.textContent = '删除';
  del.addEventListener('click', () => {
    tr.remove();
    updateRulesEmpty();
  });
  tdDel.append(del);
  tr.append(tdOn, tdKw, tdReply, tdDel);
  rulesBody.append(tr);
  updateRulesEmpty();
  return tr;
}

function updateRulesEmpty() {
  $('rulesEmpty').hidden = rulesBody.children.length > 0;
}

/** 读取话术库；关键词和回复都为空的行忽略，只填了一半的报错。 */
function readRules() {
  const rules = [];
  for (const tr of rulesBody.querySelectorAll('tr')) {
    const keywords = tr.querySelector('.rule-keywords').value.trim();
    const reply = tr.querySelector('.rule-reply').value.trim();
    if (!keywords && !reply) continue;
    if (!splitKeywords(keywords).length || !reply) return { error: '话术库里有规则缺少关键词或回复内容。' };
    rules.push({ id: tr.dataset.id, keywords, reply, enabled: tr.querySelector('.rule-enabled').checked });
  }
  return { rules };
}

$('btnAddRule').addEventListener('click', () => addRuleRow({ enabled: true }).querySelector('.rule-keywords').focus());
$('btnImport').addEventListener('click', () => {
  const { rules, errors } = parseRulesText($('importText').value);
  rules.forEach(addRuleRow);
  $('importMsg').textContent = `已导入 ${rules.length} 条，记得点「保存」。${errors.length ? ` ${errors.join('；')}` : ''}`;
  if (rules.length) $('importText').value = '';
});

const NUMBER_FIELDS = ['intervalMinSec', 'intervalMaxSec', 'batchSize', 'batchRestMinMin', 'batchRestMaxMin', 'dailyLimit', 'sessionLimit'];
const TIME_FIELDS = ['windowStart', 'windowEnd'];

function updateCount() {
  const items = readTemplateList($('openerList'), { dryRun: true });
  const off = items.filter((it) => it.disabled).length;
  $('templateCount').textContent = items.length
    ? `当前有 ${items.length - off} 条开场白${off ? `（另有 ${off} 条已停用）` : ''}。`
    : '还没有填写开场白。';
}

// ---------- 话术列表（每条有固定编号） ----------

let library = { openers: [], groups: [], seq: 1 };
let orderSeq = 0; // 原来的顺序（按回复率排序只是显示，保存时按原顺序）

function addTemplateItem(list, item, placeholder, focus = false) {
  const id = item?.id || `T${library.seq++}`; // 新条目用新编号；删除的编号不再使用
  list.querySelector('.tpl-empty')?.remove();
  const row = document.createElement('div');
  row.className = 'tpl-item';
  row.dataset.id = id;
  row.dataset.order = String(orderSeq++);
  const label = document.createElement('span');
  label.className = 'tpl-id';
  label.textContent = id;
  const body = document.createElement('div');
  body.className = 'tpl-body';
  const text = document.createElement('textarea');
  text.spellcheck = false;
  text.placeholder = placeholder;
  text.value = item?.text || '';
  text.addEventListener('input', updateCount);
  const stats = document.createElement('div');
  stats.className = 'tpl-stats';
  body.append(text, stats);
  const actions = document.createElement('div');
  actions.className = 'tpl-actions';
  const offLabel = document.createElement('label');
  offLabel.className = 'tpl-off';
  offLabel.title = '停用后不会再被随机选中，统计保留';
  const off = document.createElement('input');
  off.type = 'checkbox';
  off.className = 'tpl-disabled';
  off.checked = Boolean(item?.disabled);
  off.addEventListener('change', () => {
    row.classList.toggle('disabled', off.checked);
    updateCount();
  });
  offLabel.append(off, ' 停用');
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'remove';
  del.textContent = '删除';
  del.title = `删除 ${id}（编号不再使用；只想不再发送的话，用「停用」可以保留统计显示）`;
  del.addEventListener('click', () => {
    row.remove();
    updateCount();
  });
  actions.append(offLabel, del);
  row.classList.toggle('disabled', off.checked);
  row.append(label, body, actions);
  list.append(row);
  renderRowStats(row);
  if (focus) text.focus();
  updateCount();
}

/** round：这组话术是第几轮的（开场白是 1）。 */
function fillTemplateList(list, items, placeholder, round) {
  list.dataset.round = String(round);
  list.replaceChildren();
  for (const item of items) addTemplateItem(list, item, placeholder);
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'tpl-empty';
    empty.textContent = '还没有话术。';
    list.append(empty);
  }
  sortList(list);
}

/**
 * 按原顺序读出 [{ id, text, disabled }]（空的忽略）。某条里写了单独一行 ---：第一段保留原编号，其余各分配新编号（停用状态相同）。
 * dryRun 时只计数，不分配编号。
 */
function readTemplateList(list, { dryRun = false } = {}) {
  const out = [];
  const rows = [...list.querySelectorAll('.tpl-item')].sort((a, b) => Number(a.dataset.order) - Number(b.dataset.order));
  for (const row of rows) {
    const parts = splitTemplates(row.querySelector('textarea').value);
    const disabled = row.querySelector('.tpl-disabled').checked;
    parts.forEach((text, i) =>
      out.push({ id: i === 0 ? row.dataset.id : dryRun ? '' : `T${library.seq++}`, text, ...(disabled ? { disabled: true } : {}) }),
    );
  }
  return out;
}

// ---------- 话术效果统计 ----------

let stats = new Map(); // `${话术ID}|${轮次}` → 统计（shared/events.js 的 templateStats）

const ROUND_NAME = (round) => (round === 1 ? '第 1 轮开场白' : `第 ${round} 轮跟进`);

/** 一行统计文字（含「样本太少」提示）。 */
function statLine(round, s) {
  const line = document.createElement('div');
  const d = describeStat(s);
  if (!d.sends) {
    line.className = 'muted';
    line.textContent = `${ROUND_NAME(round)}：还没有发送记录`;
    return line;
  }
  line.textContent = `${ROUND_NAME(round)}：发送 ${d.sends} 次 · 回复 ${d.replies} 次 · 回复率 ${d.rate}`;
  if (d.fewSamples) {
    const few = document.createElement('span');
    few.className = 'few';
    few.textContent = '样本太少，仅供参考';
    line.append(' ', few);
  }
  line.append(` · 平均回复用时 ${d.avg}`);
  return line;
}

/** 这条话术的统计：本组所在的轮次在前，其他轮次（本轮话术用完时借用）在后。 */
function renderRowStats(row) {
  const box = row.querySelector('.tpl-stats');
  if (!box) return;
  const home = Number(row.closest('.tpl-list')?.dataset.round) || 1;
  const others = [...stats.values()].filter((s) => s.templateId === row.dataset.id && s.round !== home).sort((a, b) => a.round - b.round);
  box.replaceChildren(statLine(home, stats.get(`${row.dataset.id}|${home}`)), ...others.map((s) => statLine(s.round, s)));
}

/** 本组所在轮次的回复率（没发过的排最后）。 */
function rowRate(row) {
  const home = Number(row.closest('.tpl-list')?.dataset.round) || 1;
  return describeStat(stats.get(`${row.dataset.id}|${home}`)).rateValue;
}

function sortList(list) {
  const byRate = $('statsSort').value === 'rate';
  const rows = [...list.querySelectorAll('.tpl-item')];
  rows.sort((a, b) => (byRate ? rowRate(b) - rowRate(a) : 0) || Number(a.dataset.order) - Number(b.dataset.order));
  list.append(...rows);
}

/** 没有出现在话术列表里的统计：记录自带的话术、已删除的话术、对不上的。 */
function renderOtherStats() {
  const known = new Set([...document.querySelectorAll('.tpl-item')].map((r) => r.dataset.id));
  const rest = [...stats.values()].filter((s) => !known.has(s.templateId)).sort((a, b) => a.round - b.round || a.templateId.localeCompare(b.templateId));
  const box = $('otherStats');
  box.replaceChildren();
  box.hidden = !rest.length;
  if (!rest.length) return;
  const h = document.createElement('div');
  h.className = 'hint';
  h.textContent = '其他话术（不在上面的列表里）：';
  box.append(h);
  for (const s of rest) {
    const name = s.templateId === ROW_TEMPLATE_ID ? '数据表「话术模板」列' : s.templateId === '?' ? '对不上编号（发送后话术被改过）' : `${s.templateId}（已删除）`;
    const line = statLine(s.round, s);
    line.prepend(`${name} · `);
    box.append(line);
  }
}

async function loadStats() {
  const range = document.querySelector('input[name="statsRange"]:checked')?.value || 'all';
  const to = dayKey();
  let from = '0000-01-01';
  if (range === '30') {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    from = dayKey(d.getTime());
  }
  stats = templateStats(await listEvents(from, to));
  refreshStatsView();
}

function refreshStatsView() {
  for (const row of document.querySelectorAll('.tpl-item')) renderRowStats(row);
  for (const list of document.querySelectorAll('.tpl-list')) sortList(list);
  renderOtherStats();
}

for (const r of document.querySelectorAll('input[name="statsRange"]')) r.addEventListener('change', () => loadStats().catch((err) => log.error('读取话术统计失败', err)));
$('statsSort').addEventListener('change', refreshStatsView);

/**
 * 侧边栏选定的打招呼语是按「启用的开场白」的序号存的：保存后按编号换算成新序号。
 * 选定的那条被停用或删除了 → 改回「每次随机」。
 */
function remapGreeting(before, openers) {
  const index = Number(before.greetingIndex);
  if (!(Number.isInteger(index) && index >= 0)) return -1;
  const id = enabledItems(templateLibrary(before).openers)[index]?.id;
  const next = enabledItems(openers).findIndex((it) => it.id === id);
  return id && next >= 0 ? next : -1;
}

$('btnAddOpener').addEventListener('click', () =>
  addTemplateItem($('openerList'), null, 'Hi {客户名}, this is ... from ...', true),
);

// ---------- 意向与阶段 ----------

const TAG_MAX_ITEMS = 20;
const TAG_MAX_LEN = 20;

/** 每行一个，去空白、去重。 */
function parseLines(text) {
  return [...new Set(String(text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
}

/** 根据两个文本框重建「高意向」「成交」下拉框和「停止跟进」勾选框，尽量保留原来的选择。 */
function renderTagChoices(selected) {
  const intents = parseLines($('intentOptions').value).filter((v) => v !== INTENT_UNKNOWN);
  const stages = parseLines($('stageOptions').value);
  const keep = selected || {
    highIntent: $('highIntent').value,
    dealStage: $('dealStage').value,
    stopStages: [...document.querySelectorAll('#stopStages input:checked')].map((i) => i.value),
  };
  const fill = (sel, values, current) => {
    sel.replaceChildren(new Option('（不统计）', ''), ...values.map((v) => new Option(v, v)));
    sel.value = values.includes(current) ? current : '';
  };
  fill($('highIntent'), intents, keep.highIntent);
  fill($('dealStage'), stages, keep.dealStage);
  const box = $('stopStages');
  box.replaceChildren(
    ...stages.map((v) => {
      const label = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = v;
      cb.checked = keep.stopStages.includes(v);
      label.append(cb, ' ', v);
      return label;
    }),
  );
  if (!stages.length) box.textContent = '（还没有阶段选项）';
}

function fillTagSettings(settings) {
  const t = tagOptions(settings);
  $('intentOptions').value = t.intents.filter((v) => v !== INTENT_UNKNOWN).join('\n');
  $('stageOptions').value = t.stages.join('\n');
  renderTagChoices(t);
}

/** 读取并校验意向和阶段的选项。 */
function readTagSettings() {
  const intents = parseLines($('intentOptions').value).filter((v) => v !== INTENT_UNKNOWN);
  const stages = parseLines($('stageOptions').value);
  for (const [name, list] of [['意向', intents], ['阶段', stages]]) {
    if (list.length > TAG_MAX_ITEMS) return { error: `${name}选项最多 ${TAG_MAX_ITEMS} 个。` };
    const long = list.find((v) => v.length > TAG_MAX_LEN);
    if (long) return { error: `${name}选项「${long}」太长了，每个最多 ${TAG_MAX_LEN} 个字。` };
  }
  return {
    values: {
      intentOptions: intents,
      stageOptions: stages,
      stopStages: [...document.querySelectorAll('#stopStages input:checked')].map((i) => i.value).filter((v) => stages.includes(v)),
      highIntent: $('highIntent').value,
      dealStage: $('dealStage').value,
    },
  };
}

for (const id of ['intentOptions', 'stageOptions']) $(id).addEventListener('input', () => renderTagChoices());

/** 读取并校验节奏参数，返回 { values } 或 { error }。 */
function readPacing() {
  const v = {};
  for (const key of NUMBER_FIELDS) {
    const n = Number($(key).value);
    if ($(key).value === '' || !Number.isFinite(n) || n < 0) return { error: '节奏参数必须填写非负数字。' };
    v[key] = n;
  }
  for (const key of TIME_FIELDS) {
    if (!/^\d{2}:\d{2}$/.test($(key).value)) return { error: '请填写完整的发送时间段。' };
    v[key] = $(key).value;
  }
  if (v.intervalMinSec < 5) return { error: '每条间隔最小不能少于 5 秒。' };
  if (v.intervalMinSec > v.intervalMaxSec) return { error: '每条间隔的最小值不能大于最大值。' };
  if (v.batchRestMinMin > v.batchRestMaxMin) return { error: '批间休息的最小值不能大于最大值。' };
  if (v.batchSize < 1 || v.dailyLimit < 1 || v.sessionLimit < 1) return { error: '每批数量、每日上限、会话上限至少为 1。' };
  for (const key of ['batchSize', 'dailyLimit', 'sessionLimit']) v[key] = Math.floor(v[key]);
  return { values: v };
}

async function init() {
  const settings = await getSettings();
  for (const opt of DATA_SOURCE_OPTIONS) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'dataSource';
    radio.value = opt.value;
    radio.disabled = !opt.available;
    radio.checked = settings.dataSource === opt.value;
    label.append(radio, ' ', opt.label);
    radio.addEventListener('change', updateFeishuVisibility);
    container.append(label);
  }
  $('defaultCountryCode').value = settings.defaultCountryCode ?? '';
  library = templateLibrary(settings);
  fillTemplateList($('openerList'), library.openers, 'Hi {客户名}, this is ... from ...', 1);
  $('eventRetentionDays').value = settings.eventRetentionDays;
  fillTagSettings(settings);
  $('followUpRounds').value = String(totalRounds(settings));
  buildRoundRows(settings);
  loadStats().catch((err) => log.error('读取话术统计失败', err));
  for (const r of document.querySelectorAll('input[name="followUpPriority"]')) r.checked = r.value === (settings.followUpPriority || 'followup');
  $('refusalKeywords').value = settings.refusalKeywords || '';
  const black = Object.keys(await getBlacklist());
  $('blacklistText').value = black.join('\n');
  $('blacklistCount').textContent = `（${black.length} 个号码）`;
  $('feishuAppId').value = settings.feishuAppId || '';
  $('feishuAppSecret').value = settings.feishuAppSecret || '';
  $('feishuSheetUrl').value = settings.feishuSheetUrl || '';
  showParsedUrl();
  updateFeishuVisibility();
  for (const radio of document.querySelectorAll('input[name="sendDriver"]')) radio.checked = radio.value === settings.sendDriver;
  defaultNameEl.value = settings.defaultName;
  for (const key of [...NUMBER_FIELDS, ...TIME_FIELDS]) $(key).value = settings[key];
  (settings.replyRules || []).forEach(addRuleRow);
  updateRulesEmpty();
  $('fallbackReplyEnabled').checked = Boolean(settings.fallbackReplyEnabled);
  $('fallbackReplyText').value = settings.fallbackReplyText || '';
  $('autoReplyHourlyLimit').value = settings.autoReplyHourlyLimit;
  $('autoReplyOnlyKnown').checked = Boolean(settings.autoReplyOnlyKnown);
  updateCount();
}


$('btnSave').addEventListener('click', async () => {
  const checked = container.querySelector('input[name="dataSource"]:checked');
  const pacing = readPacing();
  const rules = readRules();
  const hourly = Math.floor(Number($('autoReplyHourlyLimit').value));
  const fallbackOn = $('fallbackReplyEnabled').checked;
  const followUp = readFollowUp();
  const usingFeishu = checked?.value === 'feishu-sheet';
  let feishuError = '';
  if (usingFeishu) {
    const f = feishuForm();
    if (!f.feishuAppId || !f.feishuAppSecret) feishuError = '使用飞书电子表格时，请填写 App ID 和 App Secret。';
    else {
      try {
        feishu.parseSheetUrl(f.feishuSheetUrl);
      } catch (err) {
        feishuError = err.message;
      }
    }
  }
  const retention = Math.floor(Number($('eventRetentionDays').value));
  const openers = readTemplateList($('openerList'));
  const tagSettings = readTagSettings();
  const error =
    followUp.error ||
    tagSettings.error ||
    (openers.length && !openers.some((it) => !it.disabled) ? '开场白全部停用了，至少要启用一条。' : '') ||
    (!(retention >= 7 && retention <= 3650) ? '日志保留天数要在 7~3650 之间。' : '') ||
    feishuError ||
    pacing.error ||
    rules.error ||
    (!(hourly >= 1) ? '每小时自动回复上限至少为 1。' : '') ||
    (fallbackOn && !$('fallbackReplyText').value.trim() ? '开启兜底话术时请填写内容。' : '');
  $('pacingError').hidden = !error;
  $('pacingError').textContent = error || '';
  if (error) return;
  const driver = document.querySelector('input[name="sendDriver"]:checked');
  const before = await getSettings();
  const saved = await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    ...(driver ? { sendDriver: driver.value } : {}),
    ...libraryToSettings({ openers, groups: followUp.groups, seq: library.seq }),
    greetingIndex: remapGreeting(before, openers),
    eventRetentionDays: retention,
    ...tagSettings.values,
    defaultName: defaultNameEl.value.trim(),
    ...pacing.values,
    ...feishuForm(),
    defaultCountryCode: $('defaultCountryCode').value.replace(/\D/g, ''),
    ...followUp.values,
    replyRules: rules.rules,
    fallbackReplyEnabled: fallbackOn,
    fallbackReplyText: $('fallbackReplyText').value.trim(),
    autoReplyHourlyLimit: hourly,
    autoReplyOnlyKnown: $('autoReplyOnlyKnown').checked,
  });
  // 重新显示话术列表（拆分出来的新条目显示编号）
  library = templateLibrary(saved);
  fillTemplateList($('openerList'), library.openers, 'Hi {客户名}, this is ... from ...', 1);
  buildRoundRows(saved);
  refreshStatsView();
  log.step('保存设置', { result: `数据源 ${checked?.value || '-'}，驱动 ${driver?.value || '-'}，话术 ${rules.rules.length} 条` });
  // 每行（或逗号分隔）一个号码，按号码规则清洗（含默认国家区号）；不合格的行忽略
  const cc = $('defaultCountryCode').value.replace(/\D/g, '');
  const phones = $('blacklistText')
    .value.split(/[\n,，;；]+/)
    .map((line) => normalizePhone(line, { defaultCountryCode: cc }))
    .filter((n) => n.valid)
    .map((n) => n.phone);
  const n = await setBlacklistPhones(phones);
  $('blacklistText').value = [...new Set(phones)].join('\n');
  $('blacklistCount').textContent = `（${n} 个号码）`;
  $('savedMsg').hidden = false;
  setTimeout(() => ($('savedMsg').hidden = true), 1500);
});

init();
