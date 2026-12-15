// 数据表页面：导入（粘贴 / CSV）、导出、筛选、搜索、单元格编辑、批量删除和改回未建联。
// 所有数据读写都通过 datasource/index.js。
import * as ds from '../datasource/index.js';
import { COLUMNS, STATUS, STATUS_LIST, normalizeStatus, isContacted, normalizeStage, STAGE_LIST, STOP_STAGES, DEAL_STAGE, COOP, BY, VIDEO_REVIEW_OPTIONS, intentOptions, normalizeIntent, INTENT_UNKNOWN, REVIEW, REVIEW_KEYS, REVIEW_COLUMNS, REVIEW_VALUES, reviewOf, mapOldStage } from '../datasource/index.js';
import { reviewsReady, COLLECTING_STAGES } from '../shared/flow.js';
import { ADDRESS_FIELDS, saveAddress, getAddress, deleteAddress, formatAddress } from '../shared/address.js';
import { normalizePhone } from '../shared/phone.js';
import { parseCSV, toCSV } from '../shared/csv.js';
import { createLogger, installGlobalErrorHandlers } from '../shared/logger.js';
import { get, getSettings, saveSettings, onKeyChanged, KEYS } from '../shared/storage.js';
import { blacklistSet } from '../shared/blacklist.js';
import { typeName } from '../shared/followup.js';

const log = createLogger('数据表');
installGlobalErrorHandlers('数据表');
const $ = (id) => document.getElementById(id);

const NO_STAGE = '__none__'; // 阶段筛选 / 批量修改里的「空」
const tags = { stages: STAGE_LIST, stopStages: STOP_STAGES, dealStage: DEAL_STAGE }; // 阶段的选项（固定）
let brandNames = []; // 设置里配置的品牌（「合作品牌」下拉框）
let intents = intentOptions({}); // 意向选项（设置里可自定义，最后一个是「未判断」）
const coop = COOP; // 合作阶段（固定流程，改阶段一律经过 ds.changeStage）
/** 用下拉框修改的列。 */
const SELECT_COLUMNS = ['意向', '阶段', '合作阶段', '合作品牌', '视频审核结果', ...REVIEW_COLUMNS];
function selectOptions(col) {
  if (col === '意向') return ['', ...intents.filter((v) => v !== INTENT_UNKNOWN)];
  if (col === '阶段') return ['', ...tags.stages];
  if (col === '合作阶段') return ['', ...coop.all];
  if (col === '合作品牌') return ['', ...brandNames];
  if (REVIEW_COLUMNS.includes(col)) return ['', ...REVIEW_VALUES.filter((v) => v !== REVIEW.NONE)]; // 空 = 未提供
  return ['', ...VIDEO_REVIEW_OPTIONS];
}

const state = {
  records: [],
  selected: new Set(),
  filterStatus: '',
  filterStage: '', // '' 全部 / NO_STAGE 空 / 阶段名
  filterCoop: '', // 合作阶段：'' 全部 / NO_STAGE 空 / 阶段名
  filterIntent: '', // 意向：'' 全部 / 意向名（「未判断」包括空的）
  filterReview: '', // 三项资料（v0.18.0）：'' 全部 / pending 有待审核 / back 有退回 / ready 资料齐了 / missing 还缺资料
  sortBy: '',
  search: '',
  dirty: false, // 编辑单元格期间收到数据变化，等编辑结束再刷新
};

init().catch((err) => {
  log.error(err);
  toast(`页面初始化失败：${err.message}`, 'error');
});

async function init() {
  buildHeader();
  buildStatusFilter();
  const settings0 = await getSettings();
  brandNames = (settings0.brands || []).map((b) => b.name).filter(Boolean);
  intents = intentOptions(settings0);
  bindEvents();
  ds.onChange(scheduleReload);
  // 设置里改了品牌：重新生成下拉框
  onKeyChanged(KEYS.SETTINGS, async () => {
    const s = await getSettings();
    brandNames = (s.brands || []).map((b) => b.name).filter(Boolean);
    intents = intentOptions(s);
    if (!isEditing()) render();
  });
  await reload();
  checkReviewColumns(); // v0.18.0
}

// ---------- v0.18.0：审核列提示、开始讲解产品、批量扫描聊天历史 / AI 补判 ----------

/** 飞书表格缺三项资料的审核列：审核状态只存在这台电脑，提示我加列。 */
function checkReviewColumns() {
  ds.missingReviewColumns()
    .then((cols) => {
      if (cols.length) toast(`飞书表格缺少列：${cols.join('、')}。审核状态只存在这台电脑上，请在飞书表格里加上这几列（列名一字不差）。`, 'error');
    })
    .catch((err) => log.warn('检查审核列失败', err.message));
}

async function bg(type, data = {}) {
  const res = await chrome.runtime.sendMessage({ type, ...data });
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

async function startExplain(rec) {
  const who = rec.客户名 || `尾号 ${String(rec.手机号).slice(-4)}`;
  let res = await bg('coop:startExplain', { phone: rec.手机号 });
  if (!res.started && res.missing?.length) {
    if (!confirm(`${who} 还缺：\n${res.missing.map((m) => `· ${m}`).join('\n')}\n\n仍然开始讲解产品？（合作阶段改成「${coop.manual}」）`)) return;
    res = await bg('coop:startExplain', { phone: rec.手机号, force: true });
  }
  if (res.started) {
    toast(`${who}：合作阶段已改为「${coop.manual}」`);
    scheduleReload();
  }
}

const BATCH_LABEL = { scan: '扫描聊天历史', init: 'AI 补判' };

/** 批量任务：勾选了就只做勾选的，否则做全部符合条件的；先说要处理几个（AI 补判还说要调用几次 AI）。 */
async function startBatch(kind) {
  const phones = state.records.filter((r) => state.selected.has(r.id)).map((r) => r.手机号);
  const est = await bg('batch:estimate', { kind });
  const n = phones.length ? phones.length : est.count;
  if (!n) throw new Error(kind === 'init' ? '没有符合 AI 补判条件的号码（合作阶段为空、已经建联过）' : '没有建联过的号码');
  const scope = phones.length ? `勾选的 ${phones.length} 个号码（不符合条件的会跳过）` : `全部符合条件的 ${est.count} 个号码`;
  const msg =
    kind === 'init'
      ? `AI 补判${scope}：\n先扫描聊天历史，再把最近 60 条聊天发给 AI 判断合作阶段。\n最多调用 AI ${n} 次（今天还能调用 ${est.left} 次，到上限自动停止）。\n结果放进侧边栏「待办」→「阶段补判」，你确认后才写表。开始吗？`
      : `扫描聊天历史：${scope}。\n每个对话读最近 200 条消息（不用 AI），约 1 秒一个，需要 WhatsApp 网页版开着。开始吗？`;
  if (!confirm(msg)) return;
  await bg('batch:start', { kind, phones: phones.length ? phones : null });
  toast(`开始${BATCH_LABEL[kind]}`);
}

function renderBatch(job) {
  const bar = $('batchBar');
  bar.hidden = !job;
  if (!job) return;
  const total = job.phones?.length || 0;
  const label = BATCH_LABEL[job.kind] || '批量任务';
  const counts = `${job.done}/${total}，找到 ${job.found}${job.errors ? `，失败 ${job.errors}` : ''}`;
  $('batchText').textContent = job.running ? `${label}：${counts}${job.stop ? '（正在停止…）' : ''}` : `${label}${job.note ? `（${job.note}）` : '做完了'}：${counts}`;
  $('batchProgress').max = total || 1;
  $('batchProgress').value = job.done;
  $('btnBatchStop').hidden = !job.running;
  $('btnBatchClear').hidden = Boolean(job.running);
  $('btnBatchScan').disabled = Boolean(job.running);
  $('btnBatchInit').disabled = Boolean(job.running);
  if (!job.running) scheduleReload();
}

// ---------- 加载与渲染 ----------

let reloadTimer = null;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(reload, 150);
}

async function reload() {
  if (isEditing()) {
    state.dirty = true;
    return;
  }
  state.dirty = false;
  state.records = await ds.listAll();
  const ids = new Set(state.records.map((r) => r.id));
  for (const id of state.selected) if (!ids.has(id)) state.selected.delete(id);
  render();
}

function isEditing() {
  const el = document.activeElement;
  return Boolean(el && el.closest?.('#tbody') && (el.isContentEditable || el.tagName === 'SELECT'));
}

function buildHeader() {
  const tr = $('theadRow');
  const th = document.createElement('th');
  th.className = 'check';
  const all = document.createElement('input');
  all.type = 'checkbox';
  all.id = 'checkAll';
  all.title = '全选当前列表';
  th.append(all);
  tr.append(th);
  const idx = document.createElement('th');
  idx.textContent = '#';
  const chat = document.createElement('th');
  chat.textContent = '聊天';
  tr.append(idx, chat);
  for (const col of COLUMNS) {
    const h = document.createElement('th');
    h.textContent = col;
    if (COLUMN_TIPS[col]) h.title = COLUMN_TIPS[col];
    tr.append(h);
  }
}

// 表头的提示（鼠标停在列名上显示）
const COLUMN_TIPS = {
  话术模板: '只写文字（多条之间用单独一行 --- 分隔，随机选一条）；要带图片或只发图片的开场白，请在「话术管理」里新建',
  已发内容: '发出的开场白 / 跟进；带图片时写成「文字 [图片×N]」，只有图片时是「[图片×N]」',
};

const CUSTOM_STATUS = '__custom__';

/** 内置状态 + 表格里出现过的自定义状态。 */
function allStatuses() {
  const custom = [...new Set(state.records.map((r) => r.状态).filter((s) => s && !STATUS_LIST.includes(s)))];
  return [...STATUS_LIST, ...custom];
}

function buildStatusFilter() {
  const sel = $('filterStatus');
  const current = sel.value;
  sel.replaceChildren(new Option('全部', ''));
  for (const s of allStatuses()) sel.append(new Option(s, s));
  sel.value = allStatuses().includes(current) ? current : '';
}

/** 设置里的选项 + 表格里出现过的其他写法（例如改选项之前的旧值、飞书里手填的）。 */
function stageChoices() {
  const extra = state.records.map((r) => normalizeStage(r.阶段)).filter((v) => v && !tags.stages.includes(v));
  return [...tags.stages, ...new Set(extra)];
}

/** 筛选和批量修改的下拉框（每次渲染时重建，保留当前选择）。 */
function buildStageControls() {
  const refill = (sel, options) => {
    const current = sel.value;
    sel.replaceChildren(...options.map(([label, value]) => new Option(label, value)));
    sel.value = options.some(([, v]) => v === current) ? current : options[0][1];
    return sel.value;
  };
  state.filterStage = refill($('filterStage'), [['全部', ''], ['（空）', NO_STAGE], ...stageChoices().map((v) => [v, v])]);
  refill($('bulkStage'), [['批量改阶段…', ''], ...tags.stages.map((v) => [v, v]), ['（清空）', NO_STAGE]]);
  const coopExtra = [...new Set(state.records.map((r) => normalizeStage(r.合作阶段)).filter((v) => v && !coop.all.includes(v)))];
  state.filterCoop = refill($('filterCoop'), [['全部', ''], ['（空）', NO_STAGE], ...[...coop.all, ...coopExtra].map((v) => [v, v])]);
  refill($('bulkCoop'), [['批量改合作阶段…', ''], ...coop.all.map((v) => [v, v]), ['（清空）', NO_STAGE]]);
  const intentExtra = [...new Set(state.records.map((r) => normalizeIntent(r.意向)).filter((v) => !intents.includes(v)))];
  state.filterIntent = refill($('filterIntent'), [['全部', ''], ...[...intents, ...intentExtra].map((v) => [v, v])]);
  refill($('bulkIntent'), [['批量改意向…', ''], ...intents.filter((v) => v !== INTENT_UNKNOWN).map((v) => [v, v]), ['（清空）', NO_STAGE]]);
}

/** 意向排序：按设置里的顺序（从高到低），不认识的在「未判断」前面。 */
const intentRank = (r) => {
  const v = normalizeIntent(r.意向);
  const i = intents.indexOf(v);
  return i < 0 ? intents.length - 1.5 : i;
};

const isStopStage = (value) => tags.stopStages.includes(normalizeStage(value));

const stageRank = (r) => {
  const s = normalizeStage(r.阶段);
  const i = tags.stages.indexOf(s);
  return s === '' ? tags.stages.length + 1 : i < 0 ? tags.stages.length : i; // 空的排最后
};

const REVIEW_FILTERS = {
  pending: (r) => REVIEW_KEYS.some((k) => reviewOf(r, k) === REVIEW.PENDING),
  back: (r) => REVIEW_KEYS.some((k) => reviewOf(r, k) === REVIEW.BACK),
  ready: (r) => reviewsReady(r),
  missing: (r) => !reviewsReady(r) && COLLECTING_STAGES.includes(mapOldStage(r.合作阶段)), // 已建联 / 收集资料
};

function visibleRecords() {
  const query = state.search.trim();
  const digits = query.replace(/\D/g, '');
  const list = state.records.filter((r) => {
    if (state.filterStatus && r.状态 !== state.filterStatus) return false;
    if (state.filterStage === NO_STAGE ? normalizeStage(r.阶段) !== '' : state.filterStage && normalizeStage(r.阶段) !== state.filterStage) return false;
    if (state.filterCoop === NO_STAGE ? normalizeStage(r.合作阶段) !== '' : state.filterCoop && normalizeStage(r.合作阶段) !== state.filterCoop) return false;
    if (state.filterIntent && normalizeIntent(r.意向) !== state.filterIntent) return false;
    if (state.filterReview && !REVIEW_FILTERS[state.filterReview](r)) return false;
    if (query && !(digits && String(r.手机号).includes(digits))) return false;
    return true;
  });
  const [key, dir] = state.sortBy.split('-');
  if (key) {
    const rank = key === 'intent' ? intentRank : stageRank;
    const sign = dir === 'desc' ? -1 : 1;
    // 稳定排序：同一档保持原顺序
    return list.map((r, i) => ({ r, i })).sort((a, b) => sign * (rank(a.r) - rank(b.r)) || a.i - b.i).map((x) => x.r);
  }
  return list;
}

function render() {
  buildStatusFilter();
  buildStageControls();
  renderStats();
  const rows = visibleRecords();
  const tbody = $('tbody');
  const frag = document.createDocumentFragment();
  rows.forEach((record, i) => frag.append(renderRow(record, i + 1)));
  tbody.replaceChildren(frag);

  const empty = $('emptyHint');
  if (state.records.length === 0) {
    empty.textContent = '数据表还是空的，点击「粘贴导入」或「导入 CSV」添加客户。';
    empty.hidden = false;
  } else if (rows.length === 0) {
    empty.textContent = '没有符合条件的记录。';
    empty.hidden = false;
  } else {
    empty.hidden = true;
  }
  renderSelection();
}

/** 成交 / 停止跟进的行加颜色。 */
function markTags(tr, record) {
  const stage = normalizeStage(record.阶段);
  tr.classList.toggle('tag-deal', Boolean(tags.dealStage) && stage === tags.dealStage);
  tr.classList.toggle('tag-stopped', isStopStage(stage) && stage !== tags.dealStage);
}

function renderRow(record, index) {
  const tr = document.createElement('tr');
  tr.dataset.id = record.id;
  tr.dataset.status = record.状态;
  markTags(tr, record);
  if (state.selected.has(record.id)) tr.classList.add('selected');

  const tdCheck = document.createElement('td');
  tdCheck.className = 'check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'row-check';
  cb.checked = state.selected.has(record.id);
  tdCheck.append(cb);

  const tdIdx = document.createElement('td');
  tdIdx.className = 'idx';
  tdIdx.textContent = index;
  const tdChat = document.createElement('td');
  tdChat.className = 'chat';
  const chatBtn = document.createElement('button');
  chatBtn.type = 'button';
  chatBtn.className = 'chat-btn';
  chatBtn.textContent = '查看';
  chatBtn.title = '实时读取最近 20 条聊天';
  tdChat.append(chatBtn);
  tr.append(tdCheck, tdIdx, tdChat);

  for (const col of COLUMNS) {
    const td = document.createElement('td');
    td.classList.add(`col-${col.replace(/\s+/g, '')}`); // 类名里不能有空格（「TK 账号」→ col-TK账号）
    if (col === '状态') {
      const sel = document.createElement('select');
      sel.className = 'status-select';
      for (const s of allStatuses()) sel.append(new Option(s, s));
      sel.append(new Option('其他（自己填写）…', CUSTOM_STATUS));
      sel.value = record.状态;
      td.append(sel);
    } else if (col === '人工跟进') {
      // 人工跟进中：这段时间他再发消息不弹通知，点「结束」或清空这一格即结束
      td.className = 'col-人工跟进 takeover';
      const text = document.createElement('span');
      text.textContent = record.人工跟进 || '';
      td.append(text);
      if (String(record.人工跟进 || '').trim()) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'takeover-btn';
        btn.textContent = '结束';
        btn.title = '结束人工跟进：他再发消息时重新通知你';
        td.append(btn);
      }
    } else if (col === '收件地址') {
      // 完整地址加密存在本机，表格里只显示「城市, 国家」
      td.className = `col-${col} address`;
      const text = document.createElement('span');
      text.textContent = record.收件地址 || '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'address-btn';
      btn.textContent = record.收件地址 ? '查看' : '填写';
      btn.title = '完整地址加密保存在本机，表格里只显示城市和国家';
      td.append(text, btn);
    } else if (SELECT_COLUMNS.includes(col)) {
      // 下拉修改；表格里手填的其他写法也保留显示
      const value = normalizeStage(record[col]);
      const options = selectOptions(col);
      if (!options.includes(value)) options.push(value);
      const sel = document.createElement('select');
      sel.className = 'tag-select';
      sel.dataset.col = col;
      for (const v of options) sel.append(new Option(v || '—', v));
      sel.value = value;
      td.append(sel);
      // 「开始讲解产品」（v0.18.0）：还没开始讲解的（空、已建联、收集资料）随时可以点；缺资料时列出来让我确认
      const stage = mapOldStage(record.合作阶段);
      if (col === '合作阶段' && (!stage || COLLECTING_STAGES.includes(stage))) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'explain-btn';
        btn.textContent = '开始讲解';
        btn.title = '开始讲解产品：合作阶段改成「人工讲解」；还缺资料时会列出来让你确认';
        td.append(btn);
      }
    } else {
      td.classList.add('cell');
      td.dataset.col = col;
      td.contentEditable = 'plaintext-only';
      td.textContent = record[col] ?? '';
    }
    tr.append(td);
  }
  return tr;
}

function renderStats() {
  const counts = Object.fromEntries(allStatuses().map((s) => [s, 0]));
  for (const r of state.records) if (r.状态 in counts) counts[r.状态] += 1;
  const parts = allStatuses()
    .filter((s) => counts[s] > 0)
    .map((s) => `${s} ${counts[s]}`);
  $('stats').textContent = `共 ${state.records.length} 条` + (parts.length ? ` · ${parts.join(' · ')}` : '');
}

function renderSelection() {
  const n = state.selected.size;
  $('selectedInfo').textContent = n ? `已选 ${n} 条` : '';
  $('btnDelete').disabled = n === 0;
  $('btnResetPending').disabled = n === 0;
  $('bulkStage').disabled = n === 0;
  $('bulkCoop').disabled = n === 0;
  $('bulkIntent').disabled = n === 0;
  const visible = visibleRecords();
  const checkAll = $('checkAll');
  const selectedVisible = visible.filter((r) => state.selected.has(r.id)).length;
  checkAll.checked = visible.length > 0 && selectedVisible === visible.length;
  checkAll.indeterminate = selectedVisible > 0 && selectedVisible < visible.length;
}

// ---------- 事件 ----------

function bindEvents() {
  $('filterStatus').addEventListener('change', (e) => {
    state.filterStatus = e.target.value;
    state.selected.clear();
    render();
  });

  let searchTimer = null;
  for (const [id, key] of [
    ['filterStage', 'filterStage'],
    ['filterCoop', 'filterCoop'],
    ['filterIntent', 'filterIntent'],
    ['filterReview', 'filterReview'],
    ['sortBy', 'sortBy'],
  ]) {
    $(id).addEventListener('change', (e) => {
      state[key] = e.target.value;
      render();
    });
  }
  $('btnBatchScan').addEventListener('click', (e) => withBusy(e.currentTarget, () => startBatch('scan')));
  $('btnBatchInit').addEventListener('click', (e) => withBusy(e.currentTarget, () => startBatch('init')));
  $('btnBatchStop').addEventListener('click', (e) => withBusy(e.currentTarget, () => bg('batch:stop')));
  $('btnBatchClear').addEventListener('click', (e) => withBusy(e.currentTarget, () => bg('batch:clear')));
  onKeyChanged(KEYS.BATCH_JOB, renderBatch);
  get(KEYS.BATCH_JOB, null).then(renderBatch);
  $('bulkStage').addEventListener('change', (e) => withBusy(e.target, () => bulkSet('阶段', e.target)));
  $('bulkCoop').addEventListener('change', (e) => withBusy(e.target, () => bulkSet('合作阶段', e.target)));
  $('bulkIntent').addEventListener('change', (e) => withBusy(e.target, () => bulkSet('意向', e.target)));
  $('addrSave').addEventListener('click', () => saveAddressDialog().catch((err) => toast(`保存地址失败：${err.message}`, 'error')));
  $('addrCopy').addEventListener('click', copyAddress);
  $('addrClear').addEventListener('click', () => clearAddressDialog().catch((err) => toast(`清除失败：${err.message}`, 'error')));
  $('addrClose').addEventListener('click', () => $('addrDialog').close());
  $('search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value;
      state.selected.clear();
      render();
    }, 200);
  });

  $('checkAll').addEventListener('change', (e) => {
    for (const r of visibleRecords()) {
      if (e.target.checked) state.selected.add(r.id);
      else state.selected.delete(r.id);
    }
    render();
  });

  const tbody = $('tbody');
  tbody.addEventListener('change', onTableChange);
  tbody.addEventListener('click', (e) => {
    const resume = e.target.closest?.('.takeover-btn');
    if (resume) {
      const rec = state.records.find((r) => r.id === resume.closest('tr').dataset.id);
      if (rec) {
        resume.disabled = true;
        chrome.runtime
          .sendMessage({ type: 'coop:resume', phone: rec.手机号 })
          .then((res) => {
            if (!res?.ok) throw new Error(res?.error || '后台没有响应');
            toast(`已结束对 ${rec.客户名 || rec.手机号} 的人工跟进`);
            scheduleReload();
          })
          .catch((err) => {
            resume.disabled = false;
            toast(`恢复失败：${err.message}`, 'error');
          });
      }
      return;
    }
    const explain = e.target.closest?.('.explain-btn');
    if (explain) {
      const rec = state.records.find((r) => r.id === explain.closest('tr').dataset.id);
      if (rec) withBusy(explain, () => startExplain(rec));
      return;
    }
    const addr = e.target.closest?.('.address-btn');
    if (addr) {
      const rec = state.records.find((r) => r.id === addr.closest('tr').dataset.id);
      if (rec) openAddressDialog(rec).catch((err) => toast(`读取地址失败：${err.message}`, 'error'));
      return;
    }
    const btn = e.target.closest?.('.chat-btn');
    if (!btn) return;
    const rec = state.records.find((r) => r.id === btn.closest('tr').dataset.id);
    if (rec) showChat(rec).catch((err) => toast(`读取聊天失败：${err.message}`, 'error'));
  });
  $('chatClose').addEventListener('click', () => $('chatDialog').close());
  $('chatRefresh').addEventListener('click', () => loadChat());
  getSettings().then((st) => ($('exportLastMessage').checked = Boolean(st.exportIncludeLastMessage)));
  tbody.addEventListener('focusin', (e) => {
    const td = e.target.closest?.('td[data-col]');
    if (td && td.dataset.orig === undefined) td.dataset.orig = td.textContent;
  });
  tbody.addEventListener('keydown', (e) => {
    const td = e.target.closest?.('td[data-col]');
    if (!td) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      td.blur();
    } else if (e.key === 'Escape') {
      td.textContent = td.dataset.orig ?? td.textContent;
      td.blur();
    }
  });
  tbody.addEventListener('focusout', (e) => {
    const td = e.target.closest?.('td[data-col]');
    if (td) commitCell(td);
    // 编辑结束后，如果期间数据有变化，补一次刷新。
    setTimeout(() => {
      if (state.dirty && !isEditing()) reload();
    }, 0);
  });

  $('btnPaste').addEventListener('click', () => {
    $('pastePanel').hidden = !$('pastePanel').hidden;
    if (!$('pastePanel').hidden) $('pasteText').focus();
  });
  $('btnPasteCancel').addEventListener('click', () => {
    $('pastePanel').hidden = true;
  });
  $('btnPasteImport').addEventListener('click', onPasteImport);

  $('btnCsvImport').addEventListener('click', () => $('fileCsv').click());
  $('fileCsv').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) await withBusy($('btnCsvImport'), () => onCsvImport(file));
  });
  $('btnCsvExport').addEventListener('click', exportCsv);

  $('btnDelete').addEventListener('click', () => withBusy($('btnDelete'), deleteSelected));
  $('btnResetPending').addEventListener('click', () => withBusy($('btnResetPending'), resetSelectedToPending));
}

// ---------- 查看聊天 ----------

let chatPhone = '';

async function showChat(record) {
  chatPhone = record.手机号;
  $('chatTitle').textContent = `${record.客户名 || '（无客户名）'}  ${record.手机号}`;
  if (!$('chatDialog').open) $('chatDialog').showModal();
  await loadChat();
}

async function loadChat() {
  const body = $('chatBody');
  body.replaceChildren();
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = '正在从 WhatsApp 读取……';
  body.append(p);
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'chat:recent', phone: chatPhone, limit: 20 });
  } catch (err) {
    res = { ok: false, error: err.message };
  }
  body.replaceChildren();
  if (!res?.ok) {
    const e = document.createElement('p');
    e.className = 'hint';
    e.style.color = '#c0392b';
    e.textContent = `读取失败：${res?.error || '后台没有响应'}`;
    body.append(e);
    return;
  }
  if (!res.messages.length) {
    const e = document.createElement('p');
    e.className = 'hint';
    e.textContent = '还没有聊天记录。';
    body.append(e);
    return;
  }
  for (const m of res.messages) {
    const div = document.createElement('div');
    div.className = `bubble${m.fromMe ? ' me' : ''}`;
    const kind = typeName(m.type);
    div.textContent = m.text || `[${kind}]`;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const when = Number.isFinite(m.at) ? new Date(m.at).toLocaleString('zh-CN', { hour12: false }) : '';
    meta.textContent = `${m.fromMe ? '我' : '客户'}${kind !== '文字' && m.text ? ` · ${kind}` : ''}${when ? ` · ${when}` : ''}`;
    div.append(meta);
    body.append(div);
  }
  body.scrollTop = body.scrollHeight;
}

async function onTableChange(e) {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const id = tr.dataset.id;
  if (e.target.classList.contains('row-check')) {
    if (e.target.checked) state.selected.add(id);
    else state.selected.delete(id);
    tr.classList.toggle('selected', e.target.checked);
    renderSelection();
  } else if (e.target.classList.contains('tag-select')) {
    const col = e.target.dataset.col;
    const value = e.target.value;
    const rec0 = state.records.find((r) => r.id === id);
    if (col === '合作阶段' && value === coop.scam && !confirm(`把 ${rec0?.客户名 || rec0?.手机号 || '这位达人'} 的合作阶段改为「${value}」？\n号码加入黑名单，永不再联系。`)) {
      e.target.value = normalizeStage(rec0?.[col]);
      e.target.blur();
      return;
    }
    try {
      const updated = col === '合作阶段' ? await ds.changeStage(rec0, value, { by: BY.ME, reason: '数据表手动修改' }) : await ds.updateRecord(id, { [col]: value });
      const rec = state.records.find((r) => r.id === id);
      if (rec) Object.assign(rec, { [col]: value }, updated ? { 状态: updated.状态 } : {});
      if (rec) markTags(tr, rec);
      const stop = (col === '阶段' && isStopStage(value)) || (col === '合作阶段' && coop.stop.includes(value));
      toast(`${col}已改为「${value || '空'}」${value === coop.scam && col === '合作阶段' ? '，号码已加入黑名单' : stop ? '，已停止对他的跟进' : ''}`);
      if (col === '合作阶段') scheduleReload(); // 状态可能跟着变了
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
    e.target.blur();
  } else if (e.target.classList.contains('status-select')) {
    let value = e.target.value;
    if (value === CUSTOM_STATUS) {
      const rec = state.records.find((r) => r.id === id);
      const input = prompt('填写自定义状态（例如根据聊天内容判断的进度）：', '');
      if (!input || !input.trim()) {
        e.target.value = rec?.状态 ?? STATUS.PENDING;
        e.target.blur();
        return;
      }
      value = normalizeStatus(input);
    }
    try {
      await ds.updateRecord(id, { 状态: value });
      tr.dataset.status = value;
      toast(`状态已改为「${value}」`);
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
    e.target.blur();
  }
}

async function commitCell(td) {
  const id = td.closest('tr').dataset.id;
  const col = td.dataset.col;
  const orig = td.dataset.orig ?? '';
  delete td.dataset.orig;
  let value = td.innerText.trim();
  if (value === orig.trim()) {
    td.textContent = orig;
    return;
  }

  if (col === '手机号') {
    const { phone, valid, reason } = normalizePhone(value, { defaultCountryCode: (await getSettings()).defaultCountryCode });
    if (!valid) {
      td.textContent = orig;
      toast(`号码不合格，未保存：${reason}`, 'error');
      return;
    }
    if (state.records.some((r) => r.id !== id && r.手机号 === phone)) {
      td.textContent = orig;
      toast(`号码 ${phone} 已存在于表中，未保存`, 'error');
      return;
    }
    value = phone;
  }

  td.textContent = value;
  try {
    const updated = await ds.updateRecord(id, { [col]: value });
    const rec = state.records.find((r) => r.id === id);
    if (rec) {
      rec[col] = value;
      // 飞书记录的 id 是「行号:手机号」，改了号码或行有变动后 id 会变：换成新的 id
      if (updated?.id && updated.id !== id) {
        rec.id = updated.id;
        td.closest('tr').dataset.id = updated.id;
        if (state.selected.delete(id)) state.selected.add(updated.id);
      }
    }
    // 改了号码：加密地址是按号码存的，跟着搬过去
    if (col === '手机号' && orig && orig !== value) {
      const address = await getAddress(orig).catch(() => null);
      if (address) {
        await saveAddress(value, address);
        await deleteAddress(orig);
      }
    }
    toast('已保存');
  } catch (err) {
    td.textContent = orig;
    toast(`保存失败：${err.message}`, 'error');
  }
}

// ---------- 导入 ----------

/** 粘贴文本 → 行对象。每行「号码」或「号码,客户名,公司,国家」，分隔符：英文逗号 / 中文逗号 / Tab。 */
function parsePasteText(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(/[,，\t]/).map((s) => s.trim());
    // 第一行如果是表头（从 Excel 连表头一起复制），跳过。
    if (rows.length === 0 && /^(手机号|号码|电话|phone)$/i.test(parts[0])) continue;
    rows.push({ 手机号: parts[0], 客户名: parts[1] ?? '', 公司: parts[2] ?? '', 国家: parts[3] ?? '' });
  }
  return rows;
}

async function onPasteImport() {
  const rows = parsePasteText($('pasteText').value);
  if (rows.length === 0) {
    toast('没有可导入的内容', 'error');
    return;
  }
  await withBusy($('btnPasteImport'), async () => {
    await importRows(rows);
    $('pasteText').value = '';
    $('pastePanel').hidden = true;
  });
}

/** 优先按 UTF-8 读取；不是合法 UTF-8 时按 GB18030 读取（兼容 Excel 在中文系统里另存的 CSV）。 */
async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gb18030').decode(buf);
  }
}

/** 导出时为防止 Excel 把长号码显示成科学计数法，号码写成 ="..."；导入时还原。 */
function unwrapExcelText(s) {
  const m = /^="(.*)"$/.exec(s);
  return m ? m[1] : s;
}

/** 读取 .xlsx / .xls 的第一个工作表为二维数组（SheetJS 随插件打包在 vendor/，按需加载）。 */
async function readSpreadsheet(file) {
  const XLSX = await import('../vendor/xlsx.js');
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return [];
  // raw: true 取单元格原始值：长号码在 Excel 里是数字，格式化文本可能是 8.6138E+12。
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: '', blankrows: false });
  return rows.map((row) => row.map(cellToText));
}

function cellToText(value) {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isInteger(value) ? value.toFixed(0) : String(value);
  if (value instanceof Date) return value.toLocaleString('zh-CN', { hour12: false });
  return String(value);
}

function isSpreadsheet(file) {
  return /\.(xlsx|xls)$/i.test(file.name);
}

async function onCsvImport(file) {
  const rawTable = isSpreadsheet(file) ? await readSpreadsheet(file) : parseCSV(await readTextFile(file));
  const table = rawTable.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (table.length === 0) {
    toast('文件是空的', 'error');
    return;
  }
  const header = table[0].map((h) => String(h).trim());
  const indexOf = {};
  header.forEach((h, i) => {
    if (COLUMNS.includes(h) && !(h in indexOf)) indexOf[h] = i;
  });
  if (!('手机号' in indexOf)) {
    toast('首行表头缺少「手机号」列，无法导入', 'error');
    return;
  }
  const ignoredColumns = header.filter((h) => h && !COLUMNS.includes(h));
  const rows = table.slice(1).map((cells) => {
    const row = {};
    for (const [col, i] of Object.entries(indexOf)) row[col] = String(cells[i] ?? '').trim();
    row.手机号 = unwrapExcelText(row.手机号);
    return row;
  });
  await importRows(rows, { ignoredColumns, fileName: file.name });
}

/** 清洗、去重后写入数据表，并显示导入结果。 */
async function importRows(rows, { ignoredColumns = [], fileName = '' } = {}) {
  const existing = await ds.listAll();
  const existingPhones = new Set(existing.map((r) => r.手机号).filter(Boolean));
  const seen = new Set();
  const toAdd = [];
  const addresses = [];
  const duplicates = [];
  let added = 0;
  let invalid = 0;

  const { defaultCountryCode } = await getSettings();
  const black = await blacklistSet();
  let blacklisted = 0;
  for (const row of rows) {
    const { phone, valid, reason } = normalizePhone(row.手机号, { defaultCountryCode });
    if (phone && black.has(phone)) {
      blacklisted += 1;
      continue;
    }
    if (phone) {
      if (existingPhones.has(phone)) {
        duplicates.push(`${phone}（表中已有）`);
        continue;
      }
      if (seen.has(phone)) {
        duplicates.push(`${phone}（本次导入中重复）`);
        continue;
      }
      seen.add(phone);
    }
    const record = {};
    for (const col of COLUMNS) if (row[col] != null) record[col] = String(row[col]);
    record.手机号 = phone;
    if (valid) {
      record.状态 = normalizeStatus(record.状态);
      if (record.状态 === STATUS.SENDING) record.状态 = STATUS.PENDING;
      added += 1;
    } else {
      record.状态 = STATUS.FAILED;
      record.失败原因 = reason;
      invalid += 1;
    }
    // 导入的完整地址：加密保存在本机，表格里不留原文
    if (record.收件地址 && record.收件地址.trim() && phone) {
      addresses.push([phone, record.收件地址.trim()]);
      record.收件地址 = '（已加密，请在「查看」里补城市和国家）';
    }
    toAdd.push(record);
  }
  for (const [phone, text] of addresses) await saveAddress(phone, { line1: text });

  if (toAdd.length) await ds.addRecords(toAdd);
  log.step('导入数据', { result: `${fileName || '粘贴'}：新增 ${added}、重复 ${duplicates.length}、不合格 ${invalid}` });
  showImportResult({ added, duplicates, invalid, ignoredColumns, fileName, blacklisted });
}

function showImportResult({ added, duplicates, invalid, ignoredColumns, fileName, blacklisted = 0 }) {
  const box = $('importResult');
  box.replaceChildren();

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.textContent = '关闭';
  close.addEventListener('click', () => (box.hidden = true));

  const title = document.createElement('h3');
  title.textContent = `导入完成${fileName ? `（${fileName}）` : ''}：新增 ${added} 条、重复 ${duplicates.length} 条、不合格 ${invalid} 条`;
  box.append(close, title);

  const notes = [];
  if (blacklisted) notes.push(`有 ${blacklisted} 个号码在黑名单里（标记为骗子、旧版回复过拒绝词或手动加入），已跳过，永不再联系。`);
  if (invalid) notes.push(`不合格的 ${invalid} 条号码也已导入，状态标为「发送失败」，失败原因列写明了原因。`);
  if (duplicates.length) notes.push(`重复的 ${duplicates.length} 个号码已跳过：`);
  for (const text of notes) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = text;
    box.append(p);
  }
  if (duplicates.length) {
    const ul = document.createElement('ul');
    const LIMIT = 100;
    for (const d of duplicates.slice(0, LIMIT)) {
      const li = document.createElement('li');
      li.textContent = d;
      ul.append(li);
    }
    if (duplicates.length > LIMIT) {
      const li = document.createElement('li');
      li.textContent = `……另有 ${duplicates.length - LIMIT} 个`;
      ul.append(li);
    }
    box.append(ul);
  }
  if (ignoredColumns.length) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = `以下列不认识，已忽略：${ignoredColumns.join('、')}`;
    box.append(p);
  }
  box.hidden = false;
  if (duplicates.length) toast(`有 ${duplicates.length} 个号码已在表中或重复，已跳过`);
}

// ---------- 导出 ----------

function exportCsv() {
  const records = visibleRecords();
  if (records.length === 0) {
    toast('当前没有可导出的记录', 'error');
    return;
  }
  saveSettings({ exportIncludeLastMessage: $('exportLastMessage').checked }).catch(() => {});
  const includeLast = $('exportLastMessage').checked;
  const cols = COLUMNS.filter((c) => includeLast || c !== '最后客户消息');
  const rows = [
    cols,
    ...records.map((r) =>
      cols.map((col) => {
        const v = r[col] ?? '';
        return col === '手机号' && /^\d+$/.test(v) ? `="${v}"` : v;
      }),
    ),
  ];
  // UTF-8 带 BOM：Excel 打开不乱码。
  const blob = new Blob(['﻿' + toCSV(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `建联数据表-${timestamp()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`已导出 ${records.length} 条记录`);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------- 批量操作 ----------

async function deleteSelected() {
  const ids = [...state.selected];
  if (!ids.length) return;
  if (!confirm(`确定删除选中的 ${ids.length} 条记录吗？删除后不能恢复。`)) return;
  const n = await ds.deleteRecords(ids);
  log.step('删除记录', { result: `${n} 条` });
  state.selected.clear();
  toast(`已删除 ${n} 条记录`);
  await reload();
}

// ---------- 收件地址（加密） ----------

let addrRecord = null;

async function openAddressDialog(record) {
  if (!record.手机号) {
    toast('这条记录没有手机号，不能保存地址', 'error');
    return;
  }
  addrRecord = record;
  const address = (await getAddress(record.手机号)) || {};
  const box = $('addrFields');
  box.replaceChildren(
    ...ADDRESS_FIELDS.map(([key, label]) => {
      const l = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'text';
      input.dataset.key = key;
      input.value = address[key] || '';
      l.append(label, input);
      return l;
    }),
  );
  $('addrTitle').textContent = `收件地址：${record.客户名 || ''} ${record.手机号}`;
  $('addrDialog').showModal();
}

function readAddressDialog() {
  return Object.fromEntries([...$('addrFields').querySelectorAll('input')].map((i) => [i.dataset.key, i.value.trim()]));
}

async function saveAddressDialog() {
  if (!addrRecord) return;
  const summary = await saveAddress(addrRecord.手机号, readAddressDialog());
  const updated = await ds.updateRecord(addrRecord.id, { 收件地址: summary });
  log.step('保存收件地址', { phone: addrRecord.手机号, result: '已加密保存' });
  $('addrDialog').close();
  toast(updated?.skippedColumns?.includes('收件地址') ? '地址已加密保存在本机（表格里没有「收件地址」列，没有写摘要）' : `地址已加密保存，表格里显示「${summary || '空'}」`);
  scheduleReload();
}

async function clearAddressDialog() {
  if (!addrRecord || !confirm('清除这位达人的收件地址？清除后不能恢复。')) return;
  await deleteAddress(addrRecord.手机号);
  await ds.updateRecord(addrRecord.id, { 收件地址: '' });
  log.step('清除收件地址', { phone: addrRecord.手机号 });
  $('addrDialog').close();
  toast('已清除收件地址');
  scheduleReload();
}

async function copyAddress() {
  await navigator.clipboard.writeText(formatAddress(readAddressDialog()));
  toast('完整地址已复制（不会写进日志）');
}

/** 选中的记录批量改阶段 / 合作阶段。 */
async function bulkSet(col, select) {
  const raw = select.value;
  select.value = '';
  if (!raw) return;
  const value = raw === NO_STAGE ? '' : raw;
  const norm = normalizeStage;
  const targets = state.records.filter((r) => state.selected.has(r.id) && norm(r[col]) !== norm(value));
  if (!targets.length) {
    toast(`选中的记录${col}已经是「${value || '空'}」`);
    return;
  }
  let msg = `将 ${targets.length} 条记录的${col}改为「${value || '空'}」。`;
  if (col === '阶段' && isStopStage(value)) msg += '\n这些客户会停止自动跟进。';
  if (col === '合作阶段' && value === coop.scam) msg += `\n「${value}」：号码加入黑名单，永不再联系。`;
  else if (col === '合作阶段' && coop.stop.includes(value)) msg += '\n这些达人会停止自动跟进。';
  if (!confirm(msg)) return;
  let failed = 0;
  for (const r of targets) {
    try {
      if (col === '合作阶段') await ds.changeStage(r, value, { by: BY.ME, reason: '数据表批量修改' });
      else await ds.updateRecord(r.id, { [col]: value });
    } catch (err) {
      failed += 1;
      log.warn(`批量改${col}失败`, err.message);
    }
  }
  log.step(`批量改${col}`, { result: `${targets.length - failed} 条改为「${value || '空'}」${failed ? `，${failed} 条失败` : ''}` });
  toast(failed ? `已改 ${targets.length - failed} 条，${failed} 条失败` : `已将 ${targets.length} 条记录的${col}改为「${value || '空'}」`, failed ? 'error' : 'info');
  await reload();
}

async function resetSelectedToPending() {
  const chosen = state.records.filter((r) => state.selected.has(r.id));
  const invalid = chosen.filter((r) => !normalizePhone(r.手机号).valid);
  const targets = chosen.filter((r) => normalizePhone(r.手机号).valid && r.状态 !== STATUS.PENDING);
  if (!targets.length) {
    toast(invalid.length ? '选中的记录号码不合格，不能改回未建联' : '选中的记录已经是「未建联」', 'error');
    return;
  }
  let msg = `将 ${targets.length} 条记录改回「未建联」，并清空失败原因。`;
  if (invalid.length) msg += `\n另有 ${invalid.length} 条号码不合格，会跳过。`;
  const risky = targets.filter((r) => r.状态 === STATUS.SENDING || isContacted(r.状态)).length;
  if (risky) msg += `\n注意：其中 ${risky} 条已经建联过或正在发送，改回后可能再次发送给同一个人。`;
  if (!confirm(msg)) return;
  for (const r of targets) {
    await ds.updateRecord(r.id, { 状态: STATUS.PENDING, 失败原因: '' });
  }
  log.step('改回未建联', { result: `${targets.length} 条` });
  toast(`已将 ${targets.length} 条记录改回「未建联」`);
  await reload();
}

// ---------- 小工具 ----------

async function withBusy(button, fn) {
  button.disabled = true;
  try {
    await fn();
  } catch (err) {
    log.error(err);
    toast(`操作失败：${err.message}`, 'error');
  } finally {
    button.disabled = false;
    renderSelection();
  }
}

let toastTimer = null;
function toast(text, type = 'info') {
  const el = $('toast');
  el.textContent = text;
  el.className = `toast${type === 'error' ? ' error' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), type === 'error' ? 4000 : 2000);
}
