// 话术管理页：按用途或阶段分组显示话术库；新建、编辑、复制、删除、启用 / 停用；图片上传、粘贴、调整顺序；
// 每条显示效果统计（shared/events.js 的 templateStats）；整个话术库导出 / 导入 .zip；从文档导入（scripts/docimport.js）。
import { KEYS, getSettings, saveSettings, onKeyChanged } from '../shared/storage.js';
import { coopOptions } from '../datasource/schema.js';
import {
  PURPOSE,
  MAX_SCRIPT_IMAGES,
  coopStageList,
  getLibrary,
  updateLibrary,
  nextScriptId,
  normalizeScript,
  purposeName,
  usedImageIds,
  purposeOptions,
  purposeKey,
  fromPurposeKey,
  customPurposeNames,
  customPurposeKey,
  isCustomPurpose,
} from '../shared/scripts.js';
import { saveImage, getImage, deleteUnusedImages, extOf, typeOfExt } from '../shared/images.js';
import { listEvents, templateStats, describeStat, dayKey } from '../shared/events.js';
import { zipFiles, unzip } from '../shared/zip.js';
import { readDocument, parseBlocks } from './docimport.js';
import { buildTemplateDocx } from './docx-template.js';
import { buildAiPrompt } from './ai-prompt.js';
import { blocksToAiText, chunkText, itemsFromAi, looksUnstructured } from './ai-import.js';
import { PROVIDER_LABEL, aiConfig } from '../shared/ai.js';
import { withTimeout } from '../content/drivers/common.js';
import { createLogger, installGlobalErrorHandlers } from '../shared/logger.js';

const log = createLogger('话术管理');
installGlobalErrorHandlers('话术管理');
const $ = (id) => document.getElementById(id);

const state = {
  lib: { seq: 1, items: [] },
  settings: null,
  stats: new Map(),
  editing: null, // 正在编辑的话术（新建时 id 为空）
  editImages: [], // [{ id } 已保存的 | { blob } 新加的]
  importItems: null, // 导入预览
  zipData: null,
  selected: new Set(), // 勾选的话术 id（换筛选条件也保留）
};
const urlCache = new Map(); // 图片 id → object URL
/** 合作阶段（设置里可以自定义）。 */
const stageList = () => coopStageList(state.settings);

/** 用途选项：内置 + 自定义（设置 customPurposes）+ 话术库里出现过的自定义用途。 */
const purposeOpts = () => purposeOptions(state.settings, state.lib.items);
// 编辑框里内置用途的说明更详细一些
const EDIT_LABEL = { reminder: '阶段提醒（手动发）', nudge: '停留提醒（停留太久时自动发）', autoreply: '自动回复（达人发消息时自动发）' };
const NEW_PURPOSE = '__new__';
/** 自定义用途名称（导入时用来认用途）。 */
const customNames = () => purposeOpts().filter(([v]) => isCustomPurpose(v)).map(([, l]) => l);

async function init() {
  bindEvents();
  await reload();
  onKeyChanged(KEYS.SCRIPTS, () => reload().catch((err) => log.error(err)));
  onKeyChanged(KEYS.SETTINGS, () => reload().catch((err) => log.error(err)));
}

async function reload() {
  state.settings = await getSettings();
  state.lib = await getLibrary(state.settings);
  fillFilters();
  fillBrandFilter();
  fillStageFilter();
  await loadStats();
  render();
}

async function loadStats() {
  let from = '0000-01-01';
  if ($('statsRange').value === '30') {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    from = dayKey(d.getTime());
  }
  state.stats = templateStats(await listEvents(from, dayKey()));
}

// ---------- 筛选与分组 ----------

function fillFilters() {
  const sel = $('filterPurpose');
  const cur = sel.value;
  sel.replaceChildren(new Option('全部', ''), ...purposeOpts().map(([v, l]) => new Option(isCustomPurpose(v) ? `${l}（自定义）` : l, v)));
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
}

/** 编辑框的用途下拉框（最后一项「＋ 新增用途…」）。 */
function fillEditPurpose(value) {
  const sel = $('fPurpose');
  sel.replaceChildren(...purposeOpts().map(([v, l]) => new Option(EDIT_LABEL[v] || (isCustomPurpose(v) ? `${l}（自定义，手动发）` : l), v)), new Option('＋ 新增用途…', NEW_PURPOSE));
  sel.value = value;
  sel.dataset.prev = value;
}

/** 新增一个自定义用途，返回它的值（custom:名称）；取消或重名返回空。 */
async function addCustomPurpose(raw) {
  const name = String(raw ?? '').trim().slice(0, 20);
  if (!name) return '';
  if (name.includes(':')) throw new Error('用途名称不能包含冒号');
  if (purposeOpts().some(([, l]) => l === name) || ['跟进', '回复后跟进'].includes(name)) {
    if (customPurposeNames(state.settings).includes(name)) return customPurposeKey(name);
    throw new Error(`「${name}」和已有的用途重名了`);
  }
  state.settings = await saveSettings({ customPurposes: [...customPurposeNames(state.settings), name] });
  log.step('新增自定义用途', { result: name });
  fillFilters();
  return customPurposeKey(name);
}

function brandNames() {
  return (state.settings?.brands || []).map((b) => b.name).filter(Boolean);
}

/** 阶段筛选：设置里的合作阶段 + 话术里用到、但已不在设置里的旧阶段名。 */
function fillStageFilter() {
  const sel = $('filterStage');
  const cur = sel.value;
  const extra = [...new Set(state.lib.items.flatMap((s) => s.stages))].filter((s) => !stageList().includes(s));
  sel.replaceChildren(new Option('全部', ''), new Option('（全部阶段通用）', '__all__'), ...[...stageList(), ...extra].map((s) => new Option(extra.includes(s) ? `${s}（已不在设置里）` : s, s)));
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
  $('stageOptions').replaceChildren(...stageList().map((s) => new Option(s, s)));
}

function fillBrandFilter() {
  const sel = $('filterBrand');
  const cur = sel.value;
  sel.replaceChildren(new Option('全部', ''), new Option('（所有品牌通用）', '__all__'), ...brandNames().map((b) => new Option(b, b)));
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '';
}

function visibleItems() {
  const q = $('search').value.trim().toLowerCase();
  const purpose = $('filterPurpose').value;
  const stage = $('filterStage').value;
  const brand = $('filterBrand').value;
  return state.lib.items.filter((s) => {
    if (purpose && purposeKey(s) !== purpose) return false;
    if (stage === '__all__' ? s.stages.length : stage && !s.stages.includes(stage)) return false;
    if (brand === '__all__' ? s.brands.length : brand && !s.brands.some((b) => b.toLowerCase() === brand.toLowerCase())) return false;
    if (q && ![s.id, s.name, s.text, s.keywords, s.note, s.intent].join('\n').toLowerCase().includes(q)) return false;
    return true;
  });
}

/** 这条话术在它自己那一轮的回复率（没发过的排最后）。 */
function homeRate(s) {
  const round = s.purpose === PURPOSE.OPENER ? 1 : s.purpose === PURPOSE.FOLLOWUP ? s.round : 0;
  return round ? describeStat(state.stats.get(`${s.id}|${round}`)).rateValue : -1;
}

function groups(items) {
  const out = [];
  if ($('groupBy').value === 'stage') {
    const all = items.filter((s) => !s.stages.length);
    if (all.length) out.push(['全部阶段通用', all]);
    const extra = [...new Set(items.flatMap((s) => s.stages))].filter((s) => !stageList().includes(s));
    for (const st of [...stageList(), ...extra]) {
      const list = items.filter((s) => s.stages.includes(st));
      if (list.length) out.push([extra.includes(st) ? `${st}（已不在设置里）` : st, list]);
    }
  } else {
    for (const [key, label] of purposeOpts()) {
      const list = items.filter((s) => purposeKey(s) === key);
      if (list.length) out.push([label, list]);
    }
  }
  if ($('sortBy').value === 'rate') for (const g of out) g[1] = [...g[1]].sort((a, b) => homeRate(b) - homeRate(a));
  return out;
}

// ---------- 渲染 ----------

async function imageUrl(id) {
  if (urlCache.has(id)) return urlCache.get(id);
  const img = await getImage(id);
  const url = img ? URL.createObjectURL(img.blob) : '';
  urlCache.set(id, url);
  return url;
}

function thumb(src, title = '') {
  const img = document.createElement('img');
  img.alt = title;
  img.title = title;
  if (src) img.src = src;
  return img;
}

function chip(text, cls = '') {
  const span = document.createElement('span');
  span.className = `chip ${cls}`;
  span.textContent = text;
  return span;
}

function statsLines(s) {
  const box = document.createElement('div');
  box.className = 'stats';
  const rounds = [...state.stats.values()].filter((x) => x.templateId === s.id).map((x) => x.round);
  const home = s.purpose === PURPOSE.OPENER ? 1 : s.purpose === PURPOSE.FOLLOWUP ? s.round : 0;
  if (home && !rounds.includes(home)) rounds.unshift(home);
  if (!rounds.length) {
    box.textContent =
      s.purpose === PURPOSE.AUTOREPLY
        ? '自动回复不计入发送统计（发送记录在发送日志里）'
        : s.purpose === PURPOSE.NUDGE
          ? '停留提醒不计入发送统计（发送记录在发送日志里）'
          : s.purpose === PURPOSE.REPLY_FOLLOW
            ? '回复后跟进不计入发送统计（发送记录在发送日志里）'
            : `${purposeName(s)}是手动发的，不计入发送统计`;
    box.classList.add('meta');
    return box;
  }
  for (const round of [...new Set(rounds)].sort((a, b) => a - b)) {
    const d = describeStat(state.stats.get(`${s.id}|${round}`));
    const line = document.createElement('div');
    const name = round === 1 ? '第 1 轮开场白' : `第 ${round} 轮跟进`;
    if (!d.sends) {
      line.className = 'meta';
      line.textContent = `${name}：还没有发送记录`;
    } else {
      line.textContent = `${name}：发送 ${d.sends} · 回复 ${d.replies} · 回复率 ${d.rate}`;
      if (d.fewSamples) {
        const few = document.createElement('span');
        few.className = 'few';
        few.textContent = '样本太少，仅供参考';
        line.append(' ', few);
      }
      line.append(` · 平均回复用时 ${d.avg}`);
    }
    box.append(line);
  }
  return box;
}

function card(s) {
  const el = document.createElement('article');
  el.className = `card${s.enabled ? '' : ' off'}${state.selected.has(s.id) ? ' selected' : ''}`;
  el.dataset.id = s.id;
  const head = document.createElement('div');
  head.className = 'card-head';
  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'card-select';
  pick.dataset.action = 'select';
  pick.title = '选中这条（批量删除）';
  pick.checked = state.selected.has(s.id);
  head.append(pick);
  const id = document.createElement('span');
  id.className = 'id';
  id.textContent = s.id;
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = s.name || '（未命名）';
  name.title = s.name;
  head.append(id, name, chip(purposeName(s), 'purpose'));
  if (!s.enabled) head.append(chip('已停用', 'off'));
  const tags = document.createElement('div');
  tags.className = 'chips-line';
  tags.append(...(s.stages.length ? s.stages.map((x) => chip(x)) : [chip('全部阶段')]));
  tags.append(...(s.brands.length ? s.brands.map((x) => chip(x, 'brand')) : [chip('全部品牌', 'brand')]));
  if (s.lang) tags.append(chip(s.lang));
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = s.text || '（没有文字）';
  el.append(head, tags, text);
  const meta = [s.keywords && `关键词：${s.keywords}`, s.intent && `意图：${s.intent}`, s.note && `备注：${s.note}`].filter(Boolean);
  if (meta.length) {
    const m = document.createElement('div');
    m.className = 'meta';
    m.textContent = meta.join('　');
    el.append(m);
  }
  if (s.images.length) {
    const thumbs = document.createElement('div');
    thumbs.className = 'thumbs';
    for (const imgId of s.images) {
      const img = thumb('', imgId);
      imageUrl(imgId).then((u) => u && (img.src = u));
      thumbs.append(img);
    }
    el.append(thumbs);
  }
  el.append(statsLines(s));
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const btn = (label, action, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `small ${cls}`;
    b.textContent = label;
    b.dataset.action = action;
    return b;
  };
  const sw = document.createElement('label');
  sw.className = 'switch';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = s.enabled;
  cb.dataset.action = 'toggle';
  sw.append(cb, '启用');
  actions.append(btn('编辑', 'edit'), btn('复制', 'copy'), btn('复制文字', 'copyText'), btn('删除', 'delete', 'danger'), sw);
  el.append(actions);
  return el;
}

function render() {
  const items = visibleItems();
  const total = state.lib.items.length;
  const off = state.lib.items.filter((s) => !s.enabled).length;
  $('summary').textContent = `共 ${total} 条话术${off ? `（${off} 条已停用）` : ''}${items.length !== total ? `，当前显示 ${items.length} 条` : ''}`;
  const main = $('list');
  main.replaceChildren();
  for (const [title, list] of groups(items)) {
    const section = document.createElement('section');
    section.className = 'group';
    const h = document.createElement('h2');
    h.textContent = title;
    const count = document.createElement('span');
    count.className = 'muted';
    count.textContent = `${list.length} 条`;
    h.append(count);
    const cards = document.createElement('div');
    cards.className = 'cards';
    cards.append(...list.map(card));
    section.append(h, cards);
    main.append(section);
  }
  $('empty').hidden = items.length > 0;
  $('empty').textContent = total ? '没有符合条件的话术。' : '话术库还是空的：点「新建话术」，或「从文档导入」。';
  renderSelection();
}

/** 批量操作栏：已选数量、全选框状态、按钮可不可用。 */
function renderSelection() {
  const ids = new Set(state.lib.items.map((s) => s.id));
  for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id); // 已被删除的不算
  const n = state.selected.size;
  const visible = visibleItems();
  const visibleSelected = visible.filter((s) => state.selected.has(s.id)).length;
  const all = $('selectAll');
  all.checked = visible.length > 0 && visibleSelected === visible.length;
  all.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
  all.disabled = !visible.length;
  const hidden = n - visibleSelected;
  $('selectedInfo').textContent = n ? `已选 ${n} 条${hidden ? `（其中 ${hidden} 条不在当前筛选结果里）` : ''}` : '勾选话术卡片左上角的方框可以多选';
  $('btnDeleteSelected').disabled = !n;
  $('btnClearSelection').disabled = !n;
  $('btnDeleteAll').disabled = !state.lib.items.length;
}

/** 删除一批话术（编号不再使用；发送统计保留在发送日志里；不再用到的图片一并删除）。 */
async function deleteScripts(ids, what) {
  const set = new Set(ids);
  const n = await updateLibrary((lib) => {
    const before = lib.items.length;
    lib.items = lib.items.filter((s) => !set.has(s.id));
    return before - lib.items.length;
  });
  const images = await cleanupImages();
  for (const id of ids) state.selected.delete(id);
  log.step(what, { result: `${n} 条，清理图片 ${images} 张` });
  toast(`已删除 ${n} 条话术`);
  await reload();
}

async function deleteSelected() {
  const chosen = state.lib.items.filter((s) => state.selected.has(s.id));
  if (!chosen.length) return;
  const names = chosen.slice(0, 5).map((s) => `${s.id}「${s.name || '未命名'}」`).join('\n');
  const more = chosen.length > 5 ? `\n…等 ${chosen.length} 条` : '';
  if (!confirm(`删除选中的 ${chosen.length} 条话术？\n${names}${more}\n\n编号不会再使用；发送统计还保留在发送日志里。只想不再发送的话，可以改成停用。`)) return;
  await deleteScripts(chosen.map((s) => s.id), '批量删除话术');
}

async function deleteAll() {
  const n = state.lib.items.length;
  if (!n) return;
  const typed = prompt(`将删除话术库里的全部 ${n} 条话术和它们的图片，不能恢复。\n建议先点「导出话术库（.zip）」备份。\n\n确定的话，请输入「删除全部」：`, '');
  if (typed === null) return;
  if (typed.trim() !== '删除全部') {
    toast('输入的不是「删除全部」，没有删除', 'error');
    return;
  }
  await deleteScripts(state.lib.items.map((s) => s.id), '删除全部话术');
}

// ---------- 编辑 ----------

function chipChecks(box, values, selected) {
  box.replaceChildren(
    ...values.map((v) => {
      const label = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = v;
      cb.checked = selected.some((x) => x.toLowerCase() === v.toLowerCase());
      label.append(cb, v);
      return label;
    }),
  );
  if (!values.length) box.textContent = '（还没有配置品牌，请在设置页「品牌」里添加）';
}

function openEditor(script, { copy = false } = {}) {
  const s = script ? normalizeScript(script) : normalizeScript({ purpose: PURPOSE.OPENER });
  state.editing = copy || !script ? { ...s, id: '' } : s;
  if (copy) state.editing.name = `${s.name}（副本）`;
  state.editImages = s.images.map((id) => ({ id }));
  $('editTitle').textContent = state.editing.id ? `编辑话术 ${state.editing.id}` : copy ? '复制话术' : '新建话术';
  $('fName').value = state.editing.name;
  fillEditPurpose(purposeKey(s));
  $('fLang').value = s.lang;
  $('fEnabled').checked = s.enabled;
  // 话术里写的阶段不在设置里了也保留显示（取消勾选就去掉）
  chipChecks($('fStages'), [...new Set([...stageList(), ...s.stages])], s.stages);
  // 话术里写的品牌不在配置里也保留显示
  chipChecks($('fBrands'), [...new Set([...brandNames(), ...s.brands])], s.brands);
  $('fKeywords').value = s.keywords;
  $('fIntent').value = s.intent;
  $('fText').value = s.text;
  $('fNote').value = s.note;
  $('editError').hidden = true;
  renderEditImages();
  $('editDialog').showModal();
}

function renderEditImages() {
  const box = $('fImages');
  box.replaceChildren();
  state.editImages.forEach((img, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'thumb';
    const el = thumb('', `第 ${i + 1} 张`);
    if (img.blob) {
      img.url = img.url || URL.createObjectURL(img.blob);
      el.src = img.url;
    } else imageUrl(img.id).then((u) => u && (el.src = u));
    const actions = document.createElement('div');
    actions.className = 'thumb-actions';
    const mk = (label, title, fn, disabled = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = title;
      b.disabled = disabled;
      b.addEventListener('click', fn);
      return b;
    };
    const move = (d) => () => {
      const list = state.editImages;
      [list[i], list[i + d]] = [list[i + d], list[i]];
      renderEditImages();
    };
    actions.append(
      mk('←', '往前移', move(-1), i === 0),
      mk('→', '往后移', move(1), i === state.editImages.length - 1),
      mk('×', '移除这张', () => {
        state.editImages.splice(i, 1);
        renderEditImages();
      }),
    );
    wrap.append(el, actions);
    box.append(wrap);
  });
  $('btnAddImage').disabled = state.editImages.length >= MAX_SCRIPT_IMAGES;
}

function addEditImages(files) {
  const images = [...files].filter((f) => f.type.startsWith('image/'));
  const room = MAX_SCRIPT_IMAGES - state.editImages.length;
  if (images.length > room) toast(`每条话术最多 ${MAX_SCRIPT_IMAGES} 张图片，多出的 ${images.length - room} 张没有加入`, 'error');
  for (const f of images.slice(0, Math.max(0, room))) state.editImages.push({ blob: f });
  renderEditImages();
}

function readEditor() {
  const { purpose, round } = fromPurposeKey($('fPurpose').value);
  const checked = (box) => [...box.querySelectorAll('input:checked')].map((i) => i.value);
  const text = $('fText').value.trim();
  const name = $('fName').value.trim() || text.replace(/\s+/g, ' ').slice(0, 24);
  if (!text) return { error: '请填写话术文字。' };
  return {
    script: { ...state.editing, name, purpose, round, lang: $('fLang').value.trim(), enabled: $('fEnabled').checked, stages: checked($('fStages')), brands: checked($('fBrands')), keywords: $('fKeywords').value.trim(), intent: $('fIntent').value.trim(), text, note: $('fNote').value.trim() },
  };
}

async function saveEditor() {
  const { script, error } = readEditor();
  if (error) {
    $('editError').textContent = error;
    $('editError').hidden = false;
    return;
  }
  if (script.purpose === PURPOSE.AUTOREPLY && !script.keywords) {
    if (!confirm('自动回复话术没有填关键词，不会被任何消息触发。仍然保存吗？')) return;
  }
  // 新加的图片先存进 IndexedDB（必要时压缩）
  const ids = [];
  let compressed = 0;
  for (const img of state.editImages) {
    if (img.id) ids.push(img.id);
    else {
      const saved = await saveImage(img.blob, { name: img.blob.name || '' });
      if (saved.compressed) compressed += 1;
      ids.push(saved.id);
    }
  }
  script.images = ids;
  const savedId = await updateLibrary((lib) => {
    if (script.id) {
      const i = lib.items.findIndex((x) => x.id === script.id);
      if (i >= 0) lib.items[i] = normalizeScript(script);
      else lib.items.push(normalizeScript(script));
      return script.id;
    }
    const id = nextScriptId(lib);
    lib.items.push(normalizeScript({ ...script, id }));
    return id;
  });
  await cleanupImages();
  log.step(script.id ? '修改话术' : '新建话术', { result: `${savedId}，${purposeName(script)}，图片 ${ids.length} 张` });
  $('editDialog').close();
  toast(`已保存 ${savedId}${compressed ? `（${compressed} 张图片超过 1MB，已压缩）` : ''}`);
  await reload();
}

async function cleanupImages() {
  const lib = await getLibrary(state.settings);
  const n = await deleteUnusedImages(usedImageIds(lib, await getSettings()));
  if (n) for (const [id, url] of urlCache) if (url && !lib.items.some((s) => s.images.includes(id))) urlCache.delete(id);
  return n;
}

// ---------- 列表上的操作 ----------

async function onCardAction(e) {
  const target = e.target.closest('[data-action]');
  const cardEl = e.target.closest('.card');
  if (!target || !cardEl) return;
  const script = state.lib.items.find((s) => s.id === cardEl.dataset.id);
  if (!script) return;
  const action = target.dataset.action;
  // 启用开关和勾选框只响应 change，按钮只响应 click（同一次点击两个事件都会触发）
  if ((e.type === 'change') !== (action === 'toggle' || action === 'select')) return;
  if (action === 'select') {
    if (target.checked) state.selected.add(script.id);
    else state.selected.delete(script.id);
    cardEl.classList.toggle('selected', target.checked);
    renderSelection();
    return;
  }
  if (action === 'edit') openEditor(script);
  else if (action === 'copy') openEditor(script, { copy: true });
  else if (action === 'copyText') {
    await navigator.clipboard.writeText(script.text);
    toast(`已复制 ${script.id} 的文字，可以粘贴到 WhatsApp 发送${script.images.length ? '（图片需要另外发送）' : ''}`);
  }
  else if (action === 'delete') {
    if (!confirm(`删除话术 ${script.id}「${script.name}」？\n编号不会再使用；它的发送统计还保留在发送日志里。只想不再发送的话，可以改成停用。`)) return;
    await updateLibrary((lib) => {
      lib.items = lib.items.filter((s) => s.id !== script.id);
    });
    await cleanupImages();
    log.step('删除话术', { result: script.id });
    toast(`已删除 ${script.id}`);
    await reload();
  } else if (action === 'toggle') {
    const enabled = target.checked;
    await updateLibrary((lib) => {
      const s = lib.items.find((x) => x.id === script.id);
      if (s) s.enabled = enabled;
    });
    log.step(enabled ? '启用话术' : '停用话术', { result: script.id });
    await reload();
  }
}

// ---------- 导出 / 导入 .zip ----------

async function exportZip() {
  const lib = await getLibrary(state.settings);
  const files = [];
  const imageFiles = {};
  for (const id of [...new Set(lib.items.flatMap((s) => s.images))]) {
    const img = await getImage(id);
    if (!img) continue;
    const name = `images/${id}.${extOf(img.type)}`;
    imageFiles[id] = name;
    files.push({ name, data: img.blob, store: true });
  }
  const json = { format: 'wa-outreach-scripts', version: 1, exportedAt: new Date().toISOString(), seq: lib.seq, items: lib.items, images: imageFiles };
  files.unshift({ name: 'library.json', data: JSON.stringify(json, null, 2) });
  const blob = await zipFiles(files);
  download(blob, `话术库-${dayKey()}.zip`);
  log.step('导出话术库', { result: `${lib.items.length} 条话术，${files.length - 1} 张图片` });
  toast(`已导出 ${lib.items.length} 条话术、${files.length - 1} 张图片`);
}

async function readZip(file) {
  const files = await unzip(file);
  const raw = files.get('library.json');
  if (!raw) throw new Error('压缩包里没有 library.json，不是话术库导出的文件');
  const json = JSON.parse(new TextDecoder().decode(raw));
  if (json.format !== 'wa-outreach-scripts' || !Array.isArray(json.items)) throw new Error('library.json 格式不对，不是话术库导出的文件');
  state.zipData = { json, files };
  const imgCount = Object.keys(json.images || {}).length;
  $('zipSummary').textContent = `文件里有 ${json.items.length} 条话术、${imgCount} 张图片${json.exportedAt ? `（导出时间 ${new Date(json.exportedAt).toLocaleString('zh-CN', { hour12: false })}）` : ''}。`;
  $('zipDialog').showModal();
}

async function confirmZipImport() {
  const { json, files } = state.zipData || {};
  if (!json) return;
  const replace = document.querySelector('input[name="zipMode"]:checked')?.value === 'replace';
  if (replace && !confirm('整体替换会删除现有的全部话术（发送统计保留在日志里）。确定吗？')) return;
  // 图片：按文件内容重新保存（编号沿用文件里的）
  const idMap = new Map();
  for (const [oldId, path] of Object.entries(json.images || {})) {
    const data = files.get(path);
    if (!data) continue;
    const blob = new Blob([data], { type: typeOfExt(path) || 'image/png' });
    const saved = await saveImage(blob, { id: oldId });
    idMap.set(oldId, saved.id);
  }
  const incoming = json.items.map((s) => normalizeScript({ ...s, images: (s.images || []).map((id) => idMap.get(id)).filter(Boolean) })).filter((s) => s.id && s.text);
  const result = await updateLibrary((lib) => {
    if (replace) lib.items = [];
    let added = 0;
    let updated = 0;
    for (const s of incoming) {
      const i = lib.items.findIndex((x) => x.id === s.id);
      if (i >= 0) {
        lib.items[i] = s;
        updated += 1;
      } else {
        lib.items.push(s);
        added += 1;
      }
    }
    lib.seq = Math.max(lib.seq, Number(json.seq) || 1);
    return { added, updated };
  });
  await cleanupImages();
  $('zipDialog').close();
  state.zipData = null;
  log.step('从 zip 导入话术库', { result: `新增 ${result.added} 条，覆盖 ${result.updated} 条${replace ? '（整体替换）' : ''}` });
  toast(`导入完成：新增 ${result.added} 条，覆盖 ${result.updated} 条`);
  await reload();
}

// ---------- 从文档导入 ----------

/** 导入插件自带的示例话术（scripts/samples/creator-gifting.md），先进导入预览。 */
async function importSamples() {
  const res = await fetch(chrome.runtime.getURL('scripts/samples/creator-gifting.md'));
  if (!res.ok) throw new Error('找不到示例话术文件');
  await startDocImport(new File([await res.text()], '示例话术-达人寄样合作.md', { type: 'text/markdown' }));
}

function openAiPrompt() {
  $('aiPromptText').value = buildAiPrompt({ stages: stageList(), brands: brandNames(), customs: customNames() });
  $('aiDialog').showModal();
}

async function startDocImport(file) {
  toast('正在读取文档……');
  const { blocks, messages } = await readDocument(file);
  state.lastDoc = { blocks, messages, name: file.name };
  const parsed = parseBlocks(blocks, { stages: stageList(), customs: customNames() });
  if (!parsed.items.length) {
    if (state.settings?.aiEnabled) {
      if (confirm('这份文档不是推荐的格式，没有识别出话术。\n要用 AI 整理吗？（会把文档文字发送给设置里选择的 AI 服务商）')) await runAiOrganize({ asked: true });
      return;
    }
    throw new Error('没有识别出话术：请按「下载话术模板」里的格式整理（二级标题，或加粗分类 + 两列表格），或在设置里开启 AI 助手后用「用 AI 整理」');
  }
  showParsed(blocks, messages, file.name, parsed);
}

/** 把解析结果放进导入预览（加了合作阶段后会用同一份文档重新识别）。 */
function showParsed(blocks, messages, fileName, parsed = parseBlocks(blocks, { stages: stageList(), customs: customNames() })) {
  const { items, ignored } = parsed;
  if (!items.length) throw new Error('没有识别出话术：请按「下载话术模板」里的格式整理（二级标题，或加粗分类 + 两列表格）');
  state.importItems = items.map((it, i) => ({ ...it, key: i, removed: false }));
  const cats = [...new Set(items.map((it) => it.category))];
  $('importSummary').textContent = `${fileName}：识别到 ${items.length} 条话术，${cats.length} 个分类${ignored ? `；${ignored} 段文字不在任何话术下，已忽略` : ''}`;
  updateAiBox(looksUnstructured(parsed));
  const msgs = $('importMessages');
  const unique = [...new Set(messages)].slice(0, 5);
  msgs.replaceChildren(...unique.map((m) => Object.assign(document.createElement('li'), { textContent: `文档解析提示：${m}` })));
  msgs.hidden = !unique.length;
  // 文档里用到、但设置里没有的阶段：可以一键加到设置里
  const unknown = [...new Set(items.flatMap((it) => it.unknownStages || []))];
  state.unknownStages = unknown;
  $('unknownStages').hidden = !unknown.length;
  $('unknownStages').querySelector('span').textContent = `文档里有 ${unknown.length} 个阶段不在设置里：${unknown.join('、')}。`;
  renderImport();
  $('importPanel').hidden = false;
  $('importPanel').scrollIntoView({ behavior: 'smooth' });
  log.step('读取话术文档', { result: `${items.length} 条，${cats.length} 个分类` });
}

/** 导入预览里的「用 AI 整理」提示：文档不规范时醒目提示。 */
function updateAiBox(suggest) {
  const on = Boolean(state.settings?.aiEnabled);
  $('aiImportBox').classList.toggle('suggest', suggest);
  $('btnAiOrganize').disabled = !state.lastDoc;
  $('aiImportHint').textContent = !on
    ? '文档格式不规范、识别得不对？在设置页开启「AI 助手」后，可以让 AI 按阶段、用途整理（正文原样摘录，不会改写）。'
    : suggest
      ? '这份文档看起来不是推荐的格式（很多话术没有阶段、用途，或有文字没归到话术下）。可以让 AI 按阶段、用途整理，正文原样摘录，不会改写。'
      : '识别得不对？可以让 AI 按阶段、用途重新整理（正文原样摘录，不会改写）。';
}

/** 用 AI 整理当前文档：分段交给后台 AI，结果核对正文、分配图片后放进导入预览。 */
async function runAiOrganize({ asked = false } = {}) {
  if (!state.lastDoc) throw new Error('先选择一份文档');
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error('AI 助手没有开启：请先在设置页「AI 助手」里填写服务商和 API Key 并开启');
  const doc = blocksToAiText(state.lastDoc.blocks);
  if (!doc.text.trim()) throw new Error('文档里没有文字');
  const chunks = chunkText(doc.text);
  const provider = PROVIDER_LABEL[aiConfig(settings).provider];
  if (!asked && !confirm(`把文档文字（约 ${doc.text.length} 字，不含图片）发送给 ${provider} 整理，需要 ${chunks.length} 次 AI 调用。继续吗？`)) return;
  const btn = $('btnAiOrganize');
  btn.disabled = true;
  try {
    const all = [];
    for (let i = 0; i < chunks.length; i += 1) {
      toast(`AI 正在整理${chunks.length > 1 ? `第 ${i + 1} / ${chunks.length} 段` : ''}……（可能要 1~3 分钟）`);
      const res = await withTimeout(
        chrome.runtime.sendMessage({ type: 'ai:organize', text: chunks[i], stages: stageList(), brands: brandNames(), customs: customNames() }),
        6 * 60_000,
        'AI 整理超时',
      );
      if (!res?.ok) throw new Error(res?.error || '后台没有响应');
      all.push(...res.items);
    }
    const items = itemsFromAi(all, doc, { stages: stageList(), customs: customNames() });
    if (!items.length) throw new Error('AI 没有从文档里整理出话术');
    state.importItems = items.map((it, i) => ({ ...it, key: i, removed: false }));
    const bad = items.filter((it) => it.aiMismatch).length;
    const withImg = items.filter((it) => it.images.length).length;
    $('importSummary').textContent = `${state.lastDoc.name}：AI 整理出 ${items.length} 条话术${withImg ? `，${withImg} 条带图片` : ''}${bad ? `；${bad} 条正文和原文对不上，放在「需要核对」分类里，默认跳过` : ''}。请逐条检查后再确认导入。`;
    $('unknownStages').hidden = true;
    $('importMessages').hidden = true;
    updateAiBox(false);
    renderImport();
    $('importPanel').hidden = false;
    $('importPanel').scrollIntoView({ behavior: 'smooth' });
    log.step('AI 整理话术文档', { result: `${items.length} 条，${bad} 条需要核对，${chunks.length} 次调用` });
    toast(`AI 整理完成：${items.length} 条话术，请在导入预览里检查`);
  } finally {
    btn.disabled = false;
  }
}

function renderImport() {
  const box = $('importList');
  box.replaceChildren();
  const cats = [...new Set(state.importItems.map((it) => it.category))];
  for (const cat of cats) {
    const items = state.importItems.filter((it) => it.category === cat && !it.removed);
    if (!items.length) continue;
    const section = document.createElement('div');
    section.className = 'import-cat';
    const skipped = items.every((it) => it.skip);
    section.classList.toggle('skipped', skipped);
    const head = document.createElement('div');
    head.className = 'import-cat-head';
    const title = document.createElement('strong');
    title.textContent = `${cat || '（没有分类）'} · ${items.length} 条`;
    const skip = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = skipped;
    cb.addEventListener('change', () => {
      for (const it of items) it.skip = cb.checked;
      renderImport();
    });
    skip.append(cb, ' 跳过整个分类');
    head.append(title, skip);
    section.append(head);
    const header = document.createElement('div');
    header.className = 'import-head';
    header.append(...['名称', '用途', '阶段（逗号分隔）', '关键词', '品牌', ''].map((t) => Object.assign(document.createElement('span'), { textContent: t })));
    section.append(header);
    for (const it of items) section.append(importRow(it));
    box.append(section);
  }
}

function importRow(it) {
  const row = document.createElement('div');
  row.className = 'import-row';
  const input = (value, onInput, placeholder = '') => {
    const el = document.createElement('input');
    el.type = 'text';
    el.value = value;
    el.placeholder = placeholder;
    el.disabled = it.skip;
    el.addEventListener('input', () => onInput(el.value));
    return el;
  };
  const purpose = document.createElement('select');
  purpose.disabled = it.skip;
  purpose.append(...purposeOpts().map(([v, l]) => new Option(l, v)));
  purpose.value = purposeKey(it);
  purpose.addEventListener('change', () => Object.assign(it, fromPurposeKey(purpose.value)));
  const stages = input(it.stages.join(', '), (v) => (it.stagesText = v), '全部阶段');
  stages.setAttribute('list', 'stageOptions');
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'small danger';
  del.textContent = '删除';
  del.addEventListener('click', () => {
    it.removed = true;
    renderImport();
  });
  row.append(
    input(it.name, (v) => (it.name = v)),
    purpose,
    stages,
    input(it.keywords, (v) => (it.keywords = v), '自动回复用'),
    input(it.brands.join(', '), (v) => (it.brands = v.split(/[,，、]/).map((x) => x.trim()).filter(Boolean)), '全部品牌'),
    del,
  );
  const preview = document.createElement('div');
  preview.className = 'preview';
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = it.text || '（没有正文）';
  preview.append(text);
  if (it.note) {
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = `备注：${it.note}`;
    preview.append(note);
  }
  for (const src of it.images) preview.append(thumb(src));
  row.append(preview);
  if (it.warnings.length) {
    const warn = document.createElement('div');
    warn.className = 'warn';
    warn.textContent = `⚠ ${it.warnings.join('；')}`;
    row.append(warn);
  }
  return row;
}

async function confirmImport() {
  const chosen = state.importItems.filter((it) => !it.removed && !it.skip);
  if (!chosen.length) {
    toast('没有要导入的话术（都删除或跳过了）', 'error');
    return;
  }
  // 校验手改过的阶段
  for (const it of chosen) {
    if (it.stagesText === undefined) continue;
    const list = it.stagesText.split(/[,，、]/).map((x) => x.trim()).filter(Boolean);
    const bad = list.filter((x) => !stageList().includes(x));
    if (bad.length) {
      toast(`「${it.name}」的阶段写错了：${bad.join('、')}。可选：${stageList().join('、')}`, 'error');
      return;
    }
    it.stages = list;
  }
  if (chosen.some((it) => !String(it.text).trim())) {
    if (!confirm('有话术没有正文，会被跳过。继续吗？')) return;
  }
  const overwrite = document.querySelector('input[name="importMode"]:checked')?.value === 'overwrite';
  $('btnImportConfirm').disabled = true;
  try {
    const prepared = [];
    let compressed = 0;
    for (const it of chosen.filter((x) => String(x.text).trim())) {
      const images = [];
      for (const src of it.images) {
        const blob = await (await fetch(src)).blob(); // data: URI，本地转换，不联网
        const saved = await saveImage(blob, { name: it.name });
        if (saved.compressed) compressed += 1;
        images.push(saved.id);
      }
      prepared.push(normalizeScript({ ...it, images, enabled: true }));
    }
    const result = await updateLibrary((lib) => {
      let added = 0;
      let updated = 0;
      for (const s of prepared) {
        const same = overwrite ? lib.items.find((x) => x.name === s.name) : null;
        if (same) {
          Object.assign(same, { ...s, id: same.id, enabled: same.enabled });
          updated += 1;
        } else {
          lib.items.push({ ...s, id: nextScriptId(lib) });
          added += 1;
        }
      }
      return { added, updated };
    });
    await cleanupImages();
    log.step('从文档导入话术', { result: `新增 ${result.added} 条，覆盖 ${result.updated} 条，图片压缩 ${compressed} 张` });
    toast(`导入完成：新增 ${result.added} 条${result.updated ? `，覆盖同名 ${result.updated} 条` : ''}${compressed ? `；${compressed} 张图片超过 1MB 已压缩` : ''}`);
    state.importItems = null;
    $('importPanel').hidden = true;
    await reload();
  } finally {
    $('btnImportConfirm').disabled = false;
  }
}

// ---------- 小工具 ----------

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

let toastTimer = null;
function toast(text, type = 'info') {
  const el = $('toast');
  el.textContent = text;
  el.className = `toast${type === 'error' ? ' error' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), type === 'error' ? 6000 : 2500);
}

const guard = (label, fn) => (...args) =>
  Promise.resolve()
    .then(() => fn(...args))
    .catch((err) => {
      log.error(`${label}失败`, err);
      toast(`${label}失败：${err.message}`, 'error');
    });

// ---------- 自定义用途 ----------

function renderPurposeList() {
  const box = $('purposeList');
  const names = purposeOpts().filter(([v]) => isCustomPurpose(v)).map(([, l]) => l);
  box.replaceChildren(
    ...names.map((name) => {
      const row = document.createElement('div');
      row.className = 'purpose-row';
      row.dataset.name = name;
      const count = state.lib.items.filter((s) => s.purpose === customPurposeKey(name)).length;
      const mk = (label, action, cls = '') => {
        const b = Object.assign(document.createElement('button'), { type: 'button', className: `small ${cls}`, textContent: label });
        b.dataset.action = action;
        return b;
      };
      const b1 = mk('改名', 'rename');
      const b2 = mk('删除', 'remove', 'danger');
      row.append(Object.assign(document.createElement('strong'), { textContent: name }), Object.assign(document.createElement('span'), { className: 'muted', textContent: `${count} 条话术` }), b1, b2);
      return row;
    }),
  );
  if (!names.length) box.textContent = '还没有自定义用途。';
}

async function onPurposeAction(e) {
  const btn = e.target.closest('button[data-action]');
  const name = btn?.closest('.purpose-row')?.dataset.name;
  if (!name) return;
  const key = customPurposeKey(name);
  const names = customPurposeNames(state.settings);
  if (btn.dataset.action === 'rename') {
    const next = String(prompt(`把用途「${name}」改名为：`, name) ?? '').trim().slice(0, 20);
    if (!next || next === name) return;
    if (next.includes(':')) throw new Error('用途名称不能包含冒号');
    if (purposeOpts().some(([, l]) => l === next) || ['跟进', '回复后跟进'].includes(next)) throw new Error(`「${next}」和已有的用途重名了`);
    await updateLibrary((lib) => {
      for (const s of lib.items) if (s.purpose === key) s.purpose = customPurposeKey(next);
    });
    state.settings = await saveSettings({ customPurposes: [...names.filter((n) => n !== name), next] });
    log.step('自定义用途改名', { result: `${name} → ${next}` });
  } else {
    const count = state.lib.items.filter((s) => s.purpose === key).length;
    if (!confirm(`删除用途「${name}」？${count ? `\n用这个用途的 ${count} 条话术会改成「阶段提醒」，话术本身不删除。` : ''}`)) return;
    await updateLibrary((lib) => {
      for (const s of lib.items) if (s.purpose === key) s.purpose = PURPOSE.REMINDER;
    });
    state.settings = await saveSettings({ customPurposes: names.filter((n) => n !== name) });
    log.step('删除自定义用途', { result: `${name}，${count} 条话术改为阶段提醒` });
  }
  await reload();
  renderPurposeList();
}

function bindEvents() {
  for (const id of ['groupBy', 'filterPurpose', 'filterStage', 'filterBrand', 'sortBy']) $(id).addEventListener('change', render);
  $('search').addEventListener('input', render);
  $('statsRange').addEventListener('change', guard('读取统计', async () => {
    await loadStats();
    render();
  }));
  $('btnNew').addEventListener('click', () => openEditor(null));
  $('fPurpose').addEventListener('change', guard('新增用途', async () => {
    const sel = $('fPurpose');
    if (sel.value !== NEW_PURPOSE) return (sel.dataset.prev = sel.value);
    const key = await addCustomPurpose(prompt('新用途的名称（最多 20 个字），例如：催发视频、节日问候') || '').catch((err) => {
      sel.value = sel.dataset.prev;
      throw err;
    });
    fillEditPurpose(key || sel.dataset.prev);
  }));
  $('btnPurposes').addEventListener('click', () => {
    renderPurposeList();
    $('purposeDialog').showModal();
  });
  $('btnPurposeClose').addEventListener('click', () => $('purposeDialog').close());
  $('btnAddPurpose').addEventListener('click', guard('新增用途', async () => {
    if (!(await addCustomPurpose($('newPurpose').value))) return;
    $('newPurpose').value = '';
    renderPurposeList();
  }));
  $('purposeList').addEventListener('click', guard('修改用途', onPurposeAction));
  $('selectAll').addEventListener('change', (e) => {
    // 全选 / 取消全选只针对当前筛选结果
    for (const s of visibleItems()) {
      if (e.target.checked) state.selected.add(s.id);
      else state.selected.delete(s.id);
    }
    render();
  });
  $('btnClearSelection').addEventListener('click', () => {
    state.selected.clear();
    render();
  });
  $('btnDeleteSelected').addEventListener('click', guard('批量删除话术', deleteSelected));
  $('btnDeleteAll').addEventListener('click', guard('删除全部话术', deleteAll));
  $('list').addEventListener('click', guard('操作', onCardAction));
  $('list').addEventListener('change', guard('操作', onCardAction));
  $('btnSaveScript').addEventListener('click', guard('保存话术', saveEditor));
  $('btnCancelEdit').addEventListener('click', () => $('editDialog').close());
  $('btnAddImage').addEventListener('click', () => $('fileImage').click());
  $('fileImage').addEventListener('change', (e) => {
    addEditImages(e.target.files);
    e.target.value = '';
  });
  $('editDialog').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    addEditImages(files);
  });
  $('btnExport').addEventListener('click', guard('导出话术库', exportZip));
  $('btnZipImport').addEventListener('click', () => $('fileZip').click());
  $('fileZip').addEventListener('change', guard('读取 .zip', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) await readZip(f);
  }));
  $('btnZipConfirm').addEventListener('click', guard('导入话术库', confirmZipImport));
  $('btnZipCancel').addEventListener('click', () => $('zipDialog').close());
  $('btnDocImport').addEventListener('click', () => $('fileDoc').click());
  $('fileDoc').addEventListener('change', guard('读取文档', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) await startDocImport(f);
  }));
  $('btnImportConfirm').addEventListener('click', guard('导入话术', confirmImport));
  $('btnAiOrganize').addEventListener('click', guard('AI 整理', () => runAiOrganize()));
  $('btnAddStages').addEventListener('click', guard('添加合作阶段', async () => {
    const add = state.unknownStages || [];
    if (!add.length || !state.lastDoc) return;
    if (!confirm(`把这些阶段加到设置的「推进中的阶段」末尾：${add.join('、')}？
之后可以在设置页调整顺序、改名或删除。`)) return;
    const s = await getSettings();
    const c = coopOptions(s);
    await saveSettings({ coopStages: [...c.stages, ...add.filter((x) => !c.all.includes(x))] });
    state.settings = await getSettings();
    fillStageFilter();
    showParsed(state.lastDoc.blocks, state.lastDoc.messages, state.lastDoc.name);
    toast(`已加入 ${add.length} 个合作阶段，并重新识别了文档`);
  }));
  $('btnImportCancel').addEventListener('click', () => {
    state.importItems = null;
    $('importPanel').hidden = true;
  });
  $('btnSamples').addEventListener('click', guard('导入示例话术', importSamples));
  $('btnAiPrompt').addEventListener('click', openAiPrompt);
  $('btnAiClose').addEventListener('click', () => $('aiDialog').close());
  $('btnAiCopy').addEventListener('click', guard('复制提示词', async () => {
    await navigator.clipboard.writeText($('aiPromptText').value);
    toast('提示词已复制，粘贴到 AI 对话框里即可');
  }));
  $('btnTemplate').addEventListener('click', guard('生成话术模板', async () => {
    download(await buildTemplateDocx(), '话术模板.docx');
    toast('已下载「话术模板.docx」');
  }));
}

// 最后再启动（上面的 const 函数都已定义）
init().catch((err) => {
  log.error(err);
  toast(`页面初始化失败：${err.message}`, 'error');
});
