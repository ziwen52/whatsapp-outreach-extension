// 设置页：数据源、发送驱动、品牌、默认称呼、自动回复、自动跟进、意向与阶段、AI 助手（options/ai-settings.js）、日志、发送节奏。
// 开场白、跟进话术和自动回复话术在「话术管理」页（scripts/）。
import { DATA_SOURCE_OPTIONS, tagOptions, coopOptions, INTENT_UNKNOWN } from '../datasource/index.js';
import * as feishu from '../datasource/feishu-sheet.js';
import { getSettings, saveSettings } from '../shared/storage.js';
import { getLibrary, PURPOSE, MAX_BRAND_IMAGES, normalizeBrand, usedImageIds } from '../shared/scripts.js';
import { saveImage, getImage, deleteUnusedImages } from '../shared/images.js';
import { createLogger, installGlobalErrorHandlers } from '../shared/logger.js';

const log = createLogger('设置');
installGlobalErrorHandlers('设置');
import { getBlacklist, setBlacklistPhones } from '../shared/blacklist.js';
import { totalRounds, UNIT_LABEL } from '../shared/followup.js';
import { normalizePhone } from '../shared/phone.js';
import { initAiSettings, saveAi } from './ai-settings.js';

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
    // 这一轮的话术在「话术管理」里（用途选第 N 轮跟进）
    const count = scriptLib.items.filter((s) => s.purpose === PURPOSE.FOLLOWUP && s.round === round && s.enabled).length;
    const info = document.createElement('div');
    info.className = count ? 'hint' : 'hint warn-text';
    info.textContent = count ? `话术：${count} 条启用中（在「话术管理」里编辑）` : '还没有启用的话术：请在「话术管理」里新建，用途选「第 ' + round + ' 轮跟进」';
    div.append(h, wait, info);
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
  for (const div of $('followUpRounds2').children) {
    const round = Number(div.dataset.round);
    const value = Number(div.querySelector('.wait-value').value);
    const unit = div.querySelector('.wait-unit').value;
    if (round <= rounds) {
      if (!(value > 0)) return { error: `第 ${round - 1}→${round} 轮的等待时间要大于 0。` };
      const enabled = scriptLib.items.some((s) => s.purpose === PURPOSE.FOLLOWUP && s.round === round && s.enabled);
      if (!enabled) return { error: `第 ${round} 轮还没有启用的跟进话术：请先在「话术管理」里新建（用途选第 ${round} 轮跟进），或把总轮数改小。` };
    }
    waits.push({ value: value > 0 ? value : 72, unit });
  }
  return {
    values: {
      followUpRounds: rounds,
      followUpWaits: waits,
      followUpPriority: document.querySelector('input[name="followUpPriority"]:checked')?.value || 'followup',
      refusalKeywords: $('refusalKeywords').value.trim(),
    },
  };
}

$('followUpRounds').addEventListener('change', updateRoundVisibility);

// ---------- 回复后跟进 ----------

/** 第 n 次回复后跟进可以用的话术数量：{ own 专门的, reuse 沿用的「第 n+1 轮跟进」 }。 */
function replyFollowCounts(n) {
  const on = (s) => s.enabled && s.text;
  return {
    own: scriptLib.items.filter((s) => on(s) && s.purpose === PURPOSE.REPLY_FOLLOW && s.round === n).length,
    reuse: scriptLib.items.filter((s) => on(s) && s.purpose === PURPOSE.FOLLOWUP && s.round === n + 1).length,
  };
}

function buildReplyFollowRows(settings) {
  $('replyFollowUpRounds').value = String(Math.min(4, Math.max(0, Number(settings.replyFollowUpRounds) || 0)));
  $('replyFollowUpReuse').checked = settings.replyFollowUpReuse !== false;
  const box = $('replyFollowRows');
  box.replaceChildren();
  for (let n = 1; n <= 4; n += 1) {
    const w = (settings.replyFollowUpWaits || [])[n - 1] || { value: n === 1 ? 48 : 72, unit: 'hour' };
    const div = document.createElement('div');
    div.className = 'round';
    div.dataset.n = String(n);
    const h = document.createElement('h4');
    h.textContent = `回复后第 ${n} 次`;
    const wait = document.createElement('div');
    wait.className = 'wait';
    const value = Object.assign(document.createElement('input'), { type: 'number', min: '1', step: '1', className: 'wait-value', value: w.value });
    const unit = document.createElement('select');
    unit.className = 'wait-unit';
    for (const [k, l] of Object.entries(UNIT_LABEL)) unit.append(new Option(k === 'minute' ? `${l}（测试用）` : l, k));
    unit.value = w.unit in UNIT_LABEL ? w.unit : 'hour';
    wait.append(n === 1 ? '你最后一条消息发出后，达人一直没动静，等待' : `第 ${n - 1} 次发出后仍没动静，等待`, value, unit);
    const info = document.createElement('div');
    info.className = 'hint rf-info';
    div.append(h, wait, info);
    box.append(div);
  }
  updateReplyFollowRows();
}

function updateReplyFollowRows() {
  const rounds = Number($('replyFollowUpRounds').value);
  const reuse = $('replyFollowUpReuse').checked;
  for (const div of $('replyFollowRows').children) {
    const n = Number(div.dataset.n);
    div.hidden = n > rounds;
    const c = replyFollowCounts(n);
    const info = div.querySelector('.rf-info');
    const ok = c.own || (reuse && c.reuse);
    info.className = `hint rf-info${ok ? '' : ' warn-text'}`;
    info.textContent = c.own
      ? `话术：「回复后第 ${n} 次跟进」${c.own} 条启用中`
      : reuse && c.reuse
        ? `话术：沿用「第 ${n + 1} 轮跟进」${c.reuse} 条（也可以在「话术管理」里新建用途「回复后第 ${n} 次跟进」的专门话术）`
        : `还没有可用的话术：请在「话术管理」里新建用途「回复后第 ${n} 次跟进」${reuse ? `或「第 ${n + 1} 轮跟进」` : ''}的话术`;
  }
}

/** 读取回复后跟进设置；显示中的次数必须有等待时间和可用的话术。 */
function readReplyFollow() {
  const rounds = Number($('replyFollowUpRounds').value);
  const reuse = $('replyFollowUpReuse').checked;
  const waits = [];
  for (const div of $('replyFollowRows').children) {
    const n = Number(div.dataset.n);
    const value = Number(div.querySelector('.wait-value').value);
    const unit = div.querySelector('.wait-unit').value;
    if (n <= rounds) {
      if (!(value > 0)) return { error: `回复后第 ${n} 次跟进的等待时间要大于 0。` };
      const c = replyFollowCounts(n);
      if (!c.own && !(reuse && c.reuse)) return { error: `回复后第 ${n} 次跟进还没有可用的话术：请先在「话术管理」里新建（用途选「回复后第 ${n} 次跟进」${reuse ? `或「第 ${n + 1} 轮跟进」` : ''}），或把次数改小。` };
    }
    waits.push({ value: value > 0 ? value : 72, unit });
  }
  return { values: { replyFollowUpRounds: rounds, replyFollowUpWaits: waits, replyFollowUpReuse: reuse } };
}

$('replyFollowUpRounds').addEventListener('change', updateReplyFollowRows);
$('replyFollowUpReuse').addEventListener('change', updateReplyFollowRows);

const NUMBER_FIELDS = ['intervalMinSec', 'intervalMaxSec', 'batchSize', 'batchRestMinMin', 'batchRestMaxMin', 'dailyLimit', 'sessionLimit'];
const TIME_FIELDS = ['windowStart', 'windowEnd'];

// ---------- 品牌 ----------

let scriptLib = { items: [] }; // 话术库（显示每轮跟进话术的数量、校验用）
const brandImages = new WeakMap(); // 品牌那一块 → [{ id } 已保存的 | { blob } 新加的]

function brandField(label, cls, value, { textarea = false, placeholder = '' } = {}) {
  const wrap = document.createElement('label');
  wrap.className = 'brand-field'; // 类名只给输入框（readBrands 按类名找输入框）
  const input = document.createElement(textarea ? 'textarea' : 'input');
  if (!textarea) input.type = 'text';
  input.className = cls;
  input.value = value || '';
  input.placeholder = placeholder;
  if (textarea) input.rows = 3;
  wrap.append(label, input);
  return wrap;
}

async function renderBrandImages(box) {
  const list = brandImages.get(box) || [];
  const thumbs = box.querySelector('.brand-thumbs');
  thumbs.replaceChildren();
  for (const [i, img] of list.entries()) {
    const wrap = document.createElement('div');
    wrap.className = 'brand-thumb';
    const el = document.createElement('img');
    if (img.blob) el.src = img.url || (img.url = URL.createObjectURL(img.blob));
    else getImage(img.id).then((rec) => rec && (el.src = URL.createObjectURL(rec.blob)));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'remove';
    del.textContent = '×';
    del.title = '移除这张';
    del.addEventListener('click', () => {
      list.splice(i, 1);
      renderBrandImages(box);
    });
    wrap.append(el, del);
    thumbs.append(wrap);
  }
  box.querySelector('.brand-add-image').disabled = list.length >= MAX_BRAND_IMAGES;
}

function addBrandRow(brand) {
  const b = normalizeBrand(brand || {});
  const box = document.createElement('div');
  box.className = 'brand';
  box.dataset.id = b.id;
  brandImages.set(box, b.images.map((id) => ({ id })));
  const head = document.createElement('div');
  head.className = 'brand-head';
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'remove';
  del.textContent = '删除品牌';
  del.addEventListener('click', () => {
    if (confirm(`删除品牌「${box.querySelector('.b-name').value || '未命名'}」？保存后生效。`)) box.remove();
  });
  head.append(brandField('名称', 'b-name', b.name, { placeholder: '例如：THE FOX' }), brandField('官方 TikTok 账号', 'b-account', b.account, { placeholder: '@thefoxhair' }), del);
  const imgs = document.createElement('div');
  imgs.className = 'brand-images';
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'secondary brand-add-image';
  add.textContent = '上传示意图';
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/*';
  file.multiple = true;
  file.hidden = true;
  add.addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const list = brandImages.get(box);
    const room = MAX_BRAND_IMAGES - list.length;
    const files = [...file.files].filter((f) => f.type.startsWith('image/'));
    for (const f of files.slice(0, Math.max(0, room))) list.push({ blob: f });
    if (files.length > room) alert(`每个品牌最多 ${MAX_BRAND_IMAGES} 张示意图，多出的没有加入。`);
    file.value = '';
    renderBrandImages(box);
  });
  const thumbs = document.createElement('div');
  thumbs.className = 'brand-thumbs';
  imgs.append(Object.assign(document.createElement('span'), { className: 'hint', textContent: `视频要求示意图（0~${MAX_BRAND_IMAGES} 张）` }), thumbs, add, file);
  box.append(
    head,
    brandField('默认标签', 'b-tags', b.tags, { placeholder: '#thefoxhair #wiginstall' }),
    brandField('视频要求说明', 'b-video', b.videoReq, { textarea: true, placeholder: '例如：开箱 + 试戴，30 秒以上，带上品牌标签并 @ 我们的账号' }),
    brandField('合作标注（提醒达人标明是品牌合作）', 'b-disclosure', b.disclosure, { placeholder: '#ad #gifted' }),
    imgs,
    brandField('亚马逊店铺或产品链接（可选）', 'b-link', b.link, { placeholder: 'https://www.amazon.com/…' }),
  );
  $('brandList').append(box);
  renderBrandImages(box);
  return box;
}

/** 读出品牌（新加的图片先存进 IndexedDB）。返回 { brands } 或 { error }。 */
async function readBrands() {
  const boxes = [...$('brandList').querySelectorAll('.brand')];
  const names = new Set();
  for (const box of boxes) {
    const name = box.querySelector('.b-name').value.trim();
    if (!name) return { error: '品牌名称不能为空（不要的品牌请删除）。' };
    if (names.has(name.toLowerCase())) return { error: `品牌名称「${name}」重复了。` };
    names.add(name.toLowerCase());
  }
  const brands = [];
  for (const box of boxes) {
    const ids = [];
    for (const img of brandImages.get(box) || []) {
      if (img.id) ids.push(img.id);
      else {
        const saved = await saveImage(img.blob, { name: img.blob.name || '' });
        img.id = saved.id;
        ids.push(saved.id);
      }
    }
    brands.push(
      normalizeBrand({
        id: box.dataset.id,
        name: box.querySelector('.b-name').value,
        account: box.querySelector('.b-account').value,
        tags: box.querySelector('.b-tags').value,
        videoReq: box.querySelector('.b-video').value,
        link: box.querySelector('.b-link').value,
        disclosure: box.querySelector('.b-disclosure').value,
        images: ids,
      }),
    );
  }
  return { brands };
}

$('btnAddBrand').addEventListener('click', () => addBrandRow({}).querySelector('.b-name').focus());
$('btnOpenScripts').addEventListener('click', async () => {
  const url = chrome.runtime.getURL('scripts/scripts.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) await chrome.tabs.update(tab.id, { active: true });
  else await chrome.tabs.create({ url });
});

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

// ---------- 达人合作阶段 ----------

/** 根据两个文本框重建「第一次发出后」「等同已拒绝」下拉框和「停止跟进」勾选框，尽量保留原来的选择。 */
function renderCoopChoices(selected) {
  const stages = parseLines($('coopStages').value);
  const ends = parseLines($('coopEndStages').value).filter((s) => !stages.includes(s));
  const all = [...stages, ...ends];
  const keep = selected || {
    first: $('coopFirstStage').value,
    refused: $('coopRefusedStage').value,
    stop: [...document.querySelectorAll('#coopStopStages input:checked')].map((i) => i.value),
  };
  const fill = (sel, values, current, emptyLabel) => {
    sel.replaceChildren(new Option(emptyLabel, ''), ...values.map((v) => new Option(v, v)));
    sel.value = values.includes(current) ? current : '';
  };
  fill($('coopFirstStage'), all, keep.first, '（不自动填）');
  fill($('coopRefusedStage'), all, keep.refused, '（没有）');
  for (const [id, key] of ROLE_FIELDS) fill($(id), all, keep[key] ?? $(id).value, '（不自动推进）');
  // 停留提醒：每个阶段一行（保留已填的值）
  const nudges = keep.nudges || readNudges();
  const nudgeBox = $('coopNudges');
  const head = document.createElement('div');
  head.className = 'nudge-row nudge-head';
  head.append(...['合作阶段', '停留超过', '单位', '最多提醒'].map((t) => Object.assign(document.createElement('span'), { textContent: t })));
  nudgeBox.replaceChildren(
    head,
    ...all.map((stage) => {
      const cfg = nudges[stage] || { value: 0, unit: 'day', max: 2 };
      const row = document.createElement('div');
      row.className = 'nudge-row';
      row.dataset.stage = stage;
      const value = Object.assign(document.createElement('input'), { type: 'number', min: '0', step: '1', className: 'nudge-value', value: cfg.value || 0 });
      const unit = document.createElement('select');
      unit.className = 'nudge-unit';
      for (const [k, l] of Object.entries(UNIT_LABEL)) unit.append(new Option(k === 'minute' ? `${l}（测试用）` : l, k));
      unit.value = cfg.unit in UNIT_LABEL ? cfg.unit : 'day';
      const max = Object.assign(document.createElement('input'), { type: 'number', min: '1', step: '1', className: 'nudge-max', value: cfg.max || 2 });
      const maxCell = document.createElement('span');
      maxCell.className = 'nudge-max-cell';
      maxCell.append(max, ' 次');
      row.append(Object.assign(document.createElement('span'), { className: 'stage', textContent: stage }), value, unit, maxCell);
      return row;
    }),
  );
  const box = $('coopStopStages');
  box.replaceChildren(
    ...all.map((v) => {
      const label = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = v;
      cb.checked = keep.stop.includes(v);
      label.append(cb, ' ', v);
      return label;
    }),
  );
  if (!all.length) box.textContent = '（还没有阶段）';
}

/** 自动推进用到的阶段：[下拉框 id, coopOptions 里的字段]，设置名是 coop + 首字母大写 + Stage。 */
const ROLE_FIELDS = [
  ['coopInterestedStage', 'interested'],
  ['coopShippedStage', 'shipped'],
  ['coopReceivedStage', 'received'],
  ['coopVideoStage', 'video'],
  ['coopDoneStage', 'done'],
];

/** 停留提醒的设置：{ 阶段: { value, unit, max } }（时间为 0 的不保存）。 */
function readNudges() {
  const out = {};
  for (const row of document.querySelectorAll('#coopNudges .nudge-row:not(.nudge-head)')) {
    const value = Math.max(0, Math.floor(Number(row.querySelector('.nudge-value').value) || 0));
    if (!value) continue;
    out[row.dataset.stage] = { value, unit: row.querySelector('.nudge-unit').value, max: Math.max(1, Math.floor(Number(row.querySelector('.nudge-max').value) || 2)) };
  }
  return out;
}

function fillCoopSettings(settings) {
  const c = coopOptions(settings);
  $('coopStages').value = c.stages.join('\n');
  $('coopEndStages').value = c.endStages.join('\n');
  renderCoopChoices({ first: c.first, refused: c.refused, stop: c.stop, interested: c.interested, shipped: c.shipped, received: c.received, video: c.video, done: c.done, nudges: settings.coopNudges || {} });
}

/** 读取并校验合作阶段。 */
function readCoopSettings() {
  const stages = parseLines($('coopStages').value);
  const ends = parseLines($('coopEndStages').value).filter((s) => !stages.includes(s));
  const all = [...stages, ...ends];
  if (!stages.length) return { error: '至少要有一个推进中的合作阶段。' };
  if (all.length > 30) return { error: '合作阶段最多 30 个。' };
  const long = all.find((v) => v.length > TAG_MAX_LEN);
  if (long) return { error: `合作阶段「${long}」太长了，每个最多 ${TAG_MAX_LEN} 个字。` };
  return {
    values: {
      coopStages: stages,
      coopEndStages: ends,
      coopStopStages: [...document.querySelectorAll('#coopStopStages input:checked')].map((i) => i.value).filter((v) => all.includes(v)),
      coopRefusedStage: $('coopRefusedStage').value,
      coopFirstStage: $('coopFirstStage').value,
      ...Object.fromEntries(ROLE_FIELDS.map(([id]) => [id, $(id).value])),
      coopNudges: readNudges(),
    },
  };
}

for (const id of ['coopStages', 'coopEndStages']) $(id).addEventListener('input', () => renderCoopChoices());

// ---------- 自动回复的节奏和人工接管 ----------

const AUTO_NUMBER_FIELDS = ['autoReplyDelayMinSec', 'autoReplyDelayMaxSec', 'autoReplyImageGapMinSec', 'autoReplyImageGapMaxSec', 'autoReplyPerContactDaily'];

function readAutoNumbers() {
  const v = {};
  for (const key of [...AUTO_NUMBER_FIELDS, 'takeoverHours']) {
    const n = Math.floor(Number($(key).value));
    if (!(n >= 1)) return { error: '自动回复的等待时间、图片间隔、每个达人每天次数、人工接管小时数都要填大于 0 的整数。' };
    v[key] = n;
  }
  if (v.autoReplyDelayMinSec < 5) return { error: '回复前等待最少 5 秒。' };
  if (v.autoReplyDelayMinSec > v.autoReplyDelayMaxSec) return { error: '回复前等待的最小值不能大于最大值。' };
  if (v.autoReplyImageGapMinSec > v.autoReplyImageGapMaxSec) return { error: '图片间隔的最小值不能大于最大值。' };
  return { values: v };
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
  scriptLib = await getLibrary(settings);
  for (const b of settings.brands || []) addBrandRow(b);
  $('eventRetentionDays').value = settings.eventRetentionDays;
  fillTagSettings(settings);
  fillCoopSettings(settings);
  $('followUpRounds').value = String(totalRounds(settings));
  buildRoundRows(settings);
  buildReplyFollowRows(settings);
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
  const autoCount = scriptLib.items.filter((s) => s.purpose === PURPOSE.AUTOREPLY && s.enabled).length;
  $('autoReplyScriptsInfo').textContent = `自动回复话术：${autoCount} 条启用中（在「话术管理」里编辑，用途选「自动回复」）。`;
  $('fallbackReplyEnabled').checked = Boolean(settings.fallbackReplyEnabled);
  $('fallbackReplyText').value = settings.fallbackReplyText || '';
  $('autoReplyHourlyLimit').value = settings.autoReplyHourlyLimit;
  $('autoReplyOnlyKnown').checked = Boolean(settings.autoReplyOnlyKnown);
  for (const key of AUTO_NUMBER_FIELDS) $(key).value = settings[key];
  $('autoReplyNotifyNoMatch').checked = Boolean(settings.autoReplyNotifyNoMatch);
  $('takeoverHours').value = settings.takeoverHours;
  $('takeoverForever').checked = Boolean(settings.takeoverForever);
  $('autoAdvanceEnabled').checked = Boolean(settings.autoAdvanceEnabled);
  $('receivedKeywords').value = settings.receivedKeywords || '';
  await initAiSettings();
}


$('btnSave').addEventListener('click', async () => {
  const aiSaving = saveAi(); // 要在点击后马上申请接口地址的权限（AI 设置也一起保存）
  const checked = container.querySelector('input[name="dataSource"]:checked');
  const pacing = readPacing();
  scriptLib = await getLibrary(await getSettings()); // 话术管理页可能刚改过
  const hourly = Math.floor(Number($('autoReplyHourlyLimit').value));
  const autoNums = readAutoNumbers();
  const fallbackOn = $('fallbackReplyEnabled').checked;
  const followUp = readFollowUp();
  const replyFollow = readReplyFollow();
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
  const tagSettings = readTagSettings();
  const coopSettings = readCoopSettings();
  const brands = await readBrands();
  const error =
    brands.error ||
    followUp.error ||
    replyFollow.error ||
    tagSettings.error ||
    coopSettings.error ||
    (!(retention >= 7 && retention <= 3650) ? '日志保留天数要在 7~3650 之间。' : '') ||
    feishuError ||
    pacing.error ||
    autoNums.error ||
    (!(hourly >= 1) ? '每小时自动回复上限至少为 1。' : '') ||
    (fallbackOn && !$('fallbackReplyText').value.trim() ? '开启兜底话术时请填写内容。' : '');
  $('pacingError').hidden = !error;
  $('pacingError').textContent = error || '';
  if (error) return;
  const driver = document.querySelector('input[name="sendDriver"]:checked');
  const saved = await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    ...(driver ? { sendDriver: driver.value } : {}),
    brands: brands.brands,
    eventRetentionDays: retention,
    ...tagSettings.values,
    ...coopSettings.values,
    defaultName: defaultNameEl.value.trim(),
    ...pacing.values,
    ...feishuForm(),
    defaultCountryCode: $('defaultCountryCode').value.replace(/\D/g, ''),
    ...followUp.values,
    ...replyFollow.values,
    fallbackReplyEnabled: fallbackOn,
    fallbackReplyText: $('fallbackReplyText').value.trim(),
    autoReplyHourlyLimit: hourly,
    autoReplyOnlyKnown: $('autoReplyOnlyKnown').checked,
    ...autoNums.values,
    autoReplyNotifyNoMatch: $('autoReplyNotifyNoMatch').checked,
    takeoverForever: $('takeoverForever').checked,
    autoAdvanceEnabled: $('autoAdvanceEnabled').checked,
    receivedKeywords: $('receivedKeywords').value.trim(),
  });
  buildRoundRows(saved);
  buildReplyFollowRows(saved);
  // 删掉的品牌或示意图：不再被任何话术、品牌用到的图片一并删除
  await deleteUnusedImages(usedImageIds(scriptLib, saved)).catch((err) => log.warn('清理图片失败', err.message));
  log.step('保存设置', { result: `数据源 ${checked?.value || '-'}，驱动 ${driver?.value || '-'}，品牌 ${brands.brands.length} 个` });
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
  const aiRes = await aiSaving;
  if (aiRes.error) {
    $('pacingError').hidden = false;
    $('pacingError').textContent = `其他设置已保存；AI 助手：${aiRes.error}`;
    return;
  }
  $('savedMsg').hidden = false;
  setTimeout(() => ($('savedMsg').hidden = true), 1500);
});

init();
