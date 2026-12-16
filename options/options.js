// 设置页：数据源、发送驱动、品牌、默认称呼、收到达人消息（人工接管、自动推进）、自动跟进、AI 助手（options/ai-settings.js）、日志、发送节奏。
// 开场白、跟进话术和参考素材在「话术管理」页（scripts/）。
import { DATA_SOURCE_OPTIONS, getStageBackup, getStageBackupV018 } from '../datasource/index.js';
import * as feishu from '../datasource/feishu-sheet.js';
import { getSettings, saveSettings, KEYS, get, update, onKeyChanged } from '../shared/storage.js';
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
    feishuAutoColumns: $('feishuAutoColumns').checked,
  };
}

// ---------- 飞书表格的列（v0.18.2：自动补列、名字相近的列） ----------

const fmtAt = (t) => (t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '');

function para(text, className = '') {
  const p = document.createElement('p');
  p.textContent = text;
  if (className) p.className = className;
  return p;
}

function smallButton(text, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'secondary small';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

/** 显示最近一次检查表头的结果：没补成的列和原因、名字相近的列（改成标准名字 / 保持原样）。 */
async function renderFeishuColumns() {
  const box = $('feishuColumnsBox');
  const state = await get(KEYS.FEISHU_COLUMNS, null);
  const kept = new Set(await get(KEYS.FEISHU_ALIAS_KEEP, []));
  const parts = [];
  if (state?.missing?.length && state.error) {
    parts.push(para(`飞书表格还缺 ${state.missing.length} 列：${state.missing.join('、')}。自动补列没成功：${state.error}`, 'bad'));
    parts.push(para(feishu.COLUMNS_SCOPE_HINT, 'hint'));
  } else if (state?.missing?.length && state.disabled) {
    parts.push(para(`飞书表格缺少这些列（自动补齐已关闭，相应内容不会写入）：${state.missing.join('、')}`, 'hint'));
  } else if (state?.added?.length) {
    parts.push(para(`${fmtAt(state.at)} 已在飞书表格加了 ${state.added.length} 列：${state.added.join('、')}`, 'hint'));
  }
  for (const a of state?.aliases || []) {
    if (kept.has(`${a.col}|${a.header}`)) continue;
    const row = document.createElement('div');
    row.className = 'alias';
    const text = document.createElement('span');
    text.textContent = `表格里的「${a.header}」被当作「${a.col}」使用`;
    const rename = smallButton('改成标准名字', async () => {
      rename.disabled = true;
      try {
        await feishu.renameHeader(a.col, a.header);
        showFeishuResult(`已把表头「${a.header}」改成「${a.col}」。`, true);
      } catch (err) {
        showFeishuResult(`改名失败：${err.message}`, false);
        rename.disabled = false;
      }
    });
    const keep = smallButton('保持原样', async () => {
      await update(KEYS.FEISHU_ALIAS_KEEP, [], (list) => ({ value: [...new Set([...(Array.isArray(list) ? list : []), `${a.col}|${a.header}`])].slice(-100), result: true }));
      renderFeishuColumns();
    });
    row.append(text, rename, keep);
    parts.push(row);
  }
  box.replaceChildren(...parts);
  box.hidden = !parts.length;
}
onKeyChanged(KEYS.FEISHU_COLUMNS, renderFeishuColumns);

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
      (r.columns?.added?.length ? `\n已在飞书表格加了 ${r.columns.added.length} 列：${r.columns.added.join('、')}` : '') +
      (r.columns?.error && r.columns.missing?.length ? `\n还缺 ${r.columns.missing.length} 列，自动补列没成功：${r.columns.error}\n${r.columns.scopeHint}` : '') +
      (r.columns?.disabled && r.columns.missing?.length ? `\n表格里没有这些列（自动补齐已关闭，相应内容不会写入）：${r.columns.missing.join('、')}` : '') +
      (r.columns?.aliases?.length ? `\n名字相近的列：${r.columns.aliases.map((a) => `「${a.header}」当作「${a.col}」`).join('、')}（可以在下面改成标准名字）` : '')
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
    brandField('报名链接（可选，AI 回复里的 {报名链接}）', 'b-signup', b.signupLink, { placeholder: 'https://…' }),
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
        signupLink: box.querySelector('.b-signup').value,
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

// ---------- 人工接管 ----------

/** 下单后问收货的天数（最多 3 个，空的不算）。 */
function readReceiptDays() {
  const days = [];
  for (const id of ['receiptDay1', 'receiptDay2', 'receiptDay3']) {
    const raw = $(id).value.trim();
    if (!raw) continue;
    const n = Math.floor(Number(raw));
    if (!(n >= 1 && n <= 365)) return { error: '问收货的天数要填 1~365 之间的整数（不需要的空着）。' };
    days.push(n);
  }
  return { values: { receiptAskDays: [...new Set(days)].sort((a, b) => a - b) } };
}

function readTakeover() {
  const n = Math.floor(Number($('takeoverHours').value));
  if (!(n >= 1)) return { error: '人工跟进的小时数要填大于 0 的整数。' };
  return { values: { takeoverHours: n } };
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
  $('feishuAutoColumns').checked = settings.feishuAutoColumns !== false;
  renderFeishuColumns();
  showParsedUrl();
  updateFeishuVisibility();
  for (const radio of document.querySelectorAll('input[name="sendDriver"]')) radio.checked = radio.value === settings.sendDriver;
  defaultNameEl.value = settings.defaultName;
  for (const key of [...NUMBER_FIELDS, ...TIME_FIELDS]) $(key).value = settings[key];
  $('autoReplyOnlyKnown').checked = Boolean(settings.autoReplyOnlyKnown);
  $('takeoverHours').value = settings.takeoverHours;
  $('takeoverForever').checked = Boolean(settings.takeoverForever);
  $('autoCreateInbound').checked = settings.autoCreateInbound !== false;
  const days = Array.isArray(settings.receiptAskDays) ? settings.receiptAskDays : [];
  ['receiptDay1', 'receiptDay2', 'receiptDay3'].forEach((id, i) => ($(id).value = days[i] ?? ''));
  const backup = await getStageBackup();
  $('stageBackupInfo').textContent = backup?.records?.length ? `共 ${backup.records.length} 条。` : '（这台电脑上没有需要迁移的旧阶段。）';
  $('btnStageBackup').disabled = !backup?.records?.length;
  const b18 = await getStageBackupV018();
  $('stageBackupV018Info').textContent = b18?.records?.length ? `共 ${b18.records.length} 条。` : '（这台电脑上没有需要迁移的旧阶段。）';
  $('btnStageBackupV018').disabled = !b18?.records?.length;
  await initAiSettings();
}


$('btnSave').addEventListener('click', async () => {
  const aiSaving = saveAi(); // 要在点击后马上申请接口地址的权限（AI 设置也一起保存）
  const checked = container.querySelector('input[name="dataSource"]:checked');
  const pacing = readPacing();
  scriptLib = await getLibrary(await getSettings()); // 话术管理页可能刚改过
  const takeover = readTakeover();
  const receipt = readReceiptDays();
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
  const brands = await readBrands();
  const error =
    brands.error ||
    followUp.error ||
    (!(retention >= 7 && retention <= 3650) ? '日志保留天数要在 7~3650 之间。' : '') ||
    feishuError ||
    pacing.error ||
    takeover.error ||
    receipt.error;
  $('pacingError').hidden = !error;
  $('pacingError').textContent = error || '';
  if (error) return;
  const driver = document.querySelector('input[name="sendDriver"]:checked');
  const saved = await saveSettings({
    ...(checked ? { dataSource: checked.value } : {}),
    ...(driver ? { sendDriver: driver.value } : {}),
    brands: brands.brands,
    eventRetentionDays: retention,
    defaultName: defaultNameEl.value.trim(),
    ...pacing.values,
    ...feishuForm(),
    defaultCountryCode: $('defaultCountryCode').value.replace(/\D/g, ''),
    ...followUp.values,
    autoReplyOnlyKnown: $('autoReplyOnlyKnown').checked,
    ...takeover.values,
    takeoverForever: $('takeoverForever').checked,
    autoCreateInbound: $('autoCreateInbound').checked,
    ...receipt.values,
  });
  buildRoundRows(saved);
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

// v0.15.0 迁移备份：旧合作阶段导出成 JSON（只在本机，含手机号，妥善保管）
$('btnStageBackup').addEventListener('click', async () => {
  const backup = await getStageBackup();
  if (!backup?.records?.length) return;
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `合作阶段迁移备份-v0.15.0.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  log.step('导出合作阶段迁移备份', { result: `${backup.records.length} 条` });
});

// v0.18.1 一次性修复：系统提示被当成回复（查找 → 我勾选 → 备份并修复）
async function bgCall(type, data = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...data });
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}
function downloadJson(obj, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('btnFakeReplyFind').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const { items } = await bgCall('repair:fakeReplies');
    $('fakeReplyBox').hidden = false;
    $('fakeReplyInfo').textContent = items.length ? `找到 ${items.length} 条。看一下是不是都没真正回复过，再修复。` : '没有找到符合条件的记录。';
    $('btnFakeReplyFix').hidden = !items.length;
    $('fakeReplyAll').closest('table').hidden = !items.length;
    $('fakeReplyList').replaceChildren(
      ...items.map((it) => {
        const tr = document.createElement('tr');
        const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: true });
        box.dataset.id = it.id;
        const td0 = document.createElement('td');
        td0.append(box);
        tr.append(td0, ...[`尾号 ${String(it.phone).slice(-4)}`, it.name, it.status, it.sentAt, it.replyAt, it.stage || '—'].map((t) => Object.assign(document.createElement('td'), { textContent: t })));
        return tr;
      }),
    );
  } catch (err) {
    alert(`查找失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
});
$('fakeReplyAll').addEventListener('change', (e) => {
  for (const b of $('fakeReplyList').querySelectorAll('input[type=checkbox]')) b.checked = e.target.checked;
});
$('btnFakeReplyFix').addEventListener('click', async (e) => {
  const ids = [...$('fakeReplyList').querySelectorAll('input[type=checkbox]:checked')].map((b) => b.dataset.id);
  if (!ids.length) return alert('没有勾选记录');
  if (!confirm(`修复勾选的 ${ids.length} 条？状态改回等待回复、重新排跟进，清空最后回复时间和最后客户消息，删掉假的「收到回复」日志。合作阶段不动。修复前的值会自动下载一份备份。`)) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const res = await bgCall('repair:fakeRepliesApply', { ids });
    downloadJson(res.backup, `修复备份-系统提示被当成回复-${new Date().toISOString().slice(0, 10)}.json`);
    $('fakeReplyInfo').textContent = `已修复 ${res.fixed} 条，删掉「收到回复」日志 ${res.events} 条${res.skipped.length ? `；跳过 ${res.skipped.length} 条：${res.skipped.map((s) => `尾号 ${String(s.phone).slice(-4)}（${s.reason}）`).join('、')}` : ''}。备份已下载，本机也存了一份。`;
    $('fakeReplyList').replaceChildren();
    btn.hidden = true;
    $('fakeReplyAll').closest('table').hidden = true;
  } catch (err) {
    alert(`修复失败：${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

// v0.18.0 迁移备份：删掉的审核阶段和原来的审核列（只在本机，含手机号，妥善保管）
$('btnStageBackupV018').addEventListener('click', async () => {
  const backup = await getStageBackupV018();
  if (!backup?.records?.length) return;
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `合作阶段迁移备份-v0.18.0.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  log.step('导出 v0.18.0 合作阶段迁移备份', { result: `${backup.records.length} 条` });
});
