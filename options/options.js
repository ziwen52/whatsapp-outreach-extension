// 设置页：数据源、发送驱动、开场白模板、默认称呼、自动回复话术库、发送节奏。
import { DATA_SOURCE_OPTIONS } from '../datasource/index.js';
import * as feishu from '../datasource/feishu-sheet.js';
import { getSettings, saveSettings } from '../shared/storage.js';
import { splitTemplates } from '../shared/template.js';
import { createLogger, installGlobalErrorHandlers } from '../shared/logger.js';

const log = createLogger('设置');
installGlobalErrorHandlers('设置');
import { parseRulesText, newRuleId, splitKeywords } from '../shared/replies.js';
import { getBlacklist, setBlacklistPhones } from '../shared/blacklist.js';
import { totalRounds, UNIT_LABEL } from '../shared/followup.js';
import { normalizePhone } from '../shared/phone.js';

const $ = (id) => document.getElementById(id);
const container = $('dataSourceOptions');
const templatesEl = $('templates');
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
    const tpl = document.createElement('textarea');
    tpl.className = 'round-templates';
    tpl.spellcheck = false;
    tpl.placeholder = `第 ${round} 轮的跟进话术，多条用单独一行 --- 分隔，随机选一条；支持 {客户名} 等变量`;
    tpl.value = (settings.followUpTemplates || [])[round - 2] || '';
    div.append(h, wait, tpl);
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
  const templates = [];
  for (const div of $('followUpRounds2').children) {
    const round = Number(div.dataset.round);
    const value = Number(div.querySelector('.wait-value').value);
    const unit = div.querySelector('.wait-unit').value;
    const text = div.querySelector('.round-templates').value;
    if (round <= rounds) {
      if (!(value > 0)) return { error: `第 ${round - 1}→${round} 轮的等待时间要大于 0。` };
      if (!splitTemplates(text).length) return { error: `第 ${round} 轮的跟进话术还没有填写。` };
    }
    waits.push({ value: value > 0 ? value : 72, unit });
    templates.push(text);
  }
  return {
    values: {
      followUpRounds: rounds,
      followUpWaits: waits,
      followUpTemplates: templates,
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
  const n = splitTemplates(templatesEl.value).length;
  $('templateCount').textContent = n ? `当前识别到 ${n} 条开场白。` : '还没有填写开场白。';
}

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
  $('followUpRounds').value = String(totalRounds(settings));
  buildRoundRows(settings);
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
  templatesEl.value = settings.templates;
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

templatesEl.addEventListener('input', updateCount);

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
  const error =
    followUp.error ||
    feishuError ||
    pacing.error ||
    rules.error ||
    (!(hourly >= 1) ? '每小时自动回复上限至少为 1。' : '') ||
    (fallbackOn && !$('fallbackReplyText').value.trim() ? '开启兜底话术时请填写内容。' : '');
  $('pacingError').hidden = !error;
  $('pacingError').textContent = error || '';
  if (error) return;
  const driver = document.querySelector('input[name="sendDriver"]:checked');
  await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    ...(driver ? { sendDriver: driver.value } : {}),
    templates: templatesEl.value,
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
