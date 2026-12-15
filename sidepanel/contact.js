// 侧边栏「对话」页：WhatsApp 里正在看的这位达人的合作阶段和意向，一键修改（合作阶段经过 ds.changeStage，算我改的）；
// 有 AI 草稿时放在最显眼的位置；AI 状态、人工跟进、不在数据表时一键添加；收起区里是 AI 最近一次判断和这位达人的最近动作。
// 按号码匹配数据表；DOM 驱动认不出号码时（对话标题是联系人名字），按「客户名」唯一匹配。
import * as ds from '../datasource/index.js';
import { STATUS, normalizeStage, COOP, BY, intentOptions, INTENT_UNKNOWN, REVIEW, REVIEW_KEYS, REVIEW_LABEL, reviewOf, mapOldStage } from '../datasource/index.js';
import { KEYS, get, getSettings } from '../shared/storage.js';
import { getCoopState, takeoverText } from '../shared/coop-state.js';
import { normalizePhone, asPhone } from '../shared/phone.js';
import { withTimeout } from '../content/drivers/common.js';
import { draftOf, draftCard } from './drafts.js';
import { actionItems } from './actions.js';
import { startExplain, notifyLocal } from './review.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('当前对话');
const $ = (id) => document.getElementById(id);
const POLL_MS = 3000;

let chat = { open: false, phone: '', name: '' };
let record = null;
let busy = false;
const coop = COOP; // 合作阶段（固定）
// 数据表的读取结果缓存 30 秒（飞书表格每次读取都要请求接口）；数据变化或换了对话时重新读
const RECORDS_TTL_MS = 30_000;
let recordsCache = { at: 0, key: '', list: [] };

function fillSelect(sel, values, current) {
  const list = [...values];
  if (!list.includes(current)) list.push(current);
  sel.replaceChildren(...list.map((v) => new Option(v || '—', v)));
  sel.value = current;
}

async function askCurrentChat() {
  const res = await withTimeout(chrome.runtime.sendMessage({ type: 'chat:current' }), 15_000, '后台没有响应');
  if (!res?.ok) throw new Error(res?.error || '读取当前对话失败');
  // 号码不是纯数字就当没认出来（按名字匹配；不显示「添加到数据表」，免得写入错误号码）
  return { open: res.open, phone: asPhone(res.phone), name: typeof res.name === 'string' ? res.name : '' };
}

async function findRecord() {
  const key = `${chat.phone}|${chat.name}`;
  if (recordsCache.key !== key || Date.now() - recordsCache.at > RECORDS_TTL_MS) {
    recordsCache = { at: Date.now(), key, list: await ds.listAll() };
  }
  const records = recordsCache.list;
  if (chat.phone) {
    const { defaultCountryCode } = await getSettings();
    const n = normalizePhone(chat.phone, { defaultCountryCode });
    const phone = n.valid ? n.phone : chat.phone;
    return { record: records.find((r) => r.手机号 === phone || r.手机号 === chat.phone) || null, by: 'phone' };
  }
  if (chat.name) {
    const same = records.filter((r) => r.客户名 && r.客户名.trim() === chat.name);
    return { record: same.length === 1 ? same[0] : null, by: 'name', ambiguous: same.length > 1 };
  }
  return { record: null, by: '' };
}

async function render(match = {}) {
  const tags = $('contactTags');
  const missing = $('contactMissing');
  const hint = $('contactHint');
  tags.hidden = true;
  missing.hidden = true;
  $('contactAiAsk').hidden = true;
  $('contactReviews').hidden = true;
  $('contactCoopActions').hidden = true;
  $('contactMore').hidden = !record;
  hint.textContent = '';
  $('contactPhone').textContent = chat.phone ? `+${chat.phone}` : '';
  const single = chat.open && Boolean(chat.phone || chat.name);
  $('contactBody').hidden = !single;
  $('contactEmpty').hidden = single;
  $('contactEmpty').textContent = chat.open ? '打开一个对话后，这里显示达人信息和 AI 草稿' : '打开一个对话后，这里显示达人信息和 AI 草稿（WhatsApp 网页版现在没有打开）';
  if (!single) return;
  $('contactName').textContent = record?.客户名 || chat.name || chat.phone;
  if (record) {
    tags.hidden = false;
    const intents = intentOptions(await getSettings()).filter((v) => v !== INTENT_UNKNOWN);
    fillSelect($('contactIntent'), ['', ...intents], normalizeStage(record.意向));
    fillSelect($('contactCoop'), ['', ...coop.all], normalizeStage(record.合作阶段));
    hint.textContent = `状态：${record.状态}${match.by === 'name' ? '（按名字匹配）' : ''}`;
    // 三项资料（v0.18.0）和「开始讲解产品」「标记已填报名」「让 AI 现在看一下」
    const stage = mapOldStage(record.合作阶段);
    $('contactReviews').hidden = false;
    $('contactReviews').textContent = REVIEW_KEYS.map((k) => `${REVIEW_LABEL[k]} ${reviewOf(record, k)}`).join(' · ');
    $('contactCoopActions').hidden = false;
    $('btnExplain').hidden = stage === coop.manual || coop.endStages.includes(stage);
    $('btnSignupClaim').hidden = ![REVIEW.NONE, REVIEW.BACK].includes(reviewOf(record, 'signup')) || coop.endStages.includes(stage);
    const mode = (await getSettings()).aiMode;
    $('btnAiNow').hidden = !mode || mode === 'off';
    $('btnAiNow').textContent = stage ? '让 AI 现在看一下' : '让 AI 补判一下';
    await renderAiAsk();
    scanOnOpen(record.手机号);
    return;
  }
  if (chat.phone) {
    missing.hidden = false;
    return;
  }
  hint.textContent = match.ambiguous
    ? `数据表里有多条记录的客户名都是「${chat.name}」，无法确定是哪一位。`
    : '认不出这个对话的号码（对话标题是联系人名字），数据表里也没有同名的客户。可以从数据表打开对话，或改用 wa-js 驱动。';
}

async function refresh() {
  if (busy || document.hidden || $('tabChat').hidden) return;
  // 正在选下拉框时不刷新，免得选项被重置
  if (document.activeElement?.closest?.('#contactCard select')) return;
  try {
    chat = await askCurrentChat();
    const match = await findRecord();
    record = match.record;
    await render(match);
    await renderTakeover();
    await renderAi();
    await renderContactActions();
  } catch (err) {
    $('contactBody').hidden = false;
    $('contactEmpty').hidden = true;
    $('contactHint').textContent = `读取当前对话失败：${err.message}`;
  }
  if (!detected) {
    detected = true;
    document.dispatchEvent(new CustomEvent('wa-chat-detected', { detail: { single: chat.open && Boolean(chat.phone || chat.name) } }));
  }
}
let detected = false;

/** 收起区：这位达人的最近动作（从全局最近动作里按号码筛选，能撤销的可以撤销）。没变就不重画。 */
let shownActions = '';
async function renderContactActions() {
  const phone = record?.手机号 || '';
  const list = phone ? (await getCoopState()).actions.filter((a) => a.phone === phone) : [];
  const key = `${phone}|${list.map((a) => `${a.id}${a.undone ? 'u' : ''}`).join(',')}`;
  if (key === shownActions) return;
  shownActions = key;
  $('contactActions').replaceChildren(...actionItems(list, 10));
}

async function save(col, value) {
  if (!record) return;
  busy = true;
  try {
    const updated = col === '合作阶段' ? await ds.changeStage(record, value, { by: BY.ME, reason: '侧边栏手动修改' }) : await ds.updateRecord(record.id, { [col]: value });
    record = { ...record, ...updated };
    recordsCache.at = 0;
    log.step(`侧边栏修改${col}`, { phone: record.手机号, result: value || '空' });
    const extra = col === '合作阶段' && value === coop.scam ? '，号码已加入黑名单' : col === '合作阶段' && coop.stop.includes(value) ? '，已停止对他的跟进' : '';
    $('contactHint').textContent = `${col}已改为「${value || '空'}」${extra}`;
    if (updated.skippedColumns?.includes(col)) $('contactHint').textContent = `表格里没有「${col}」列，没有保存。请先在飞书表格里加上这一列。`;
  } catch (err) {
    $('contactHint').textContent = `保存失败：${err.message}`;
  } finally {
    busy = false;
  }
}

async function addContact() {
  if (!asPhone(chat.phone)) return;
  const { defaultCountryCode } = await getSettings();
  const n = normalizePhone(chat.phone, { defaultCountryCode });
  if (!n.valid) {
    $('contactHint').textContent = `号码不合格，不能添加：${n.reason}`;
    return;
  }
  busy = true;
  try {
    // 状态记为「跳过」：已经在聊天的客户，不会再给他发开场白；他再发消息时会改为「主动联系·等待Amazon主页」
    const name = chat.name && !/^[+\d\s\-().]+$/.test(chat.name) ? chat.name : '';
    await ds.addRecords([{ 手机号: n.phone, 客户名: name, 状态: STATUS.SKIPPED, 备注: '从侧边栏「当前对话」添加' }]);
    log.step('从侧边栏添加客户', { phone: n.phone });
    recordsCache.at = 0;
  } catch (err) {
    $('contactHint').textContent = `添加失败：${err.message}`;
  } finally {
    busy = false;
  }
  await refresh();
}

$('contactIntent').addEventListener('change', (e) => save('意向', e.target.value).then(() => e.target.blur()));
$('contactCoop').addEventListener('change', (e) => {
  if (e.target.value === coop.scam && !confirm(`改为「${coop.scam}」：号码加入黑名单，永不再联系。确定吗？`)) {
    e.target.value = normalizeStage(record?.合作阶段);
    e.target.blur();
    return;
  }
  save('合作阶段', e.target.value).then(() => e.target.blur());
});
/** 这位达人现在能不能被 AI 处理（AI 开着时显示；条件和真实消息一样，由后台判断）。 */
async function renderAiStatus() {
  const box = $('contactAiStatus');
  const phone = record?.手机号 || '';
  let st = null;
  if (phone) {
    const res = await withTimeout(chrome.runtime.sendMessage({ type: 'ai:status', phone, record }), 10_000, '后台没有响应').catch(() => null);
    st = res?.ok ? res.status : null;
  }
  box.hidden = !st?.aiEnabled;
  if (box.hidden) return;
  box.classList.toggle('no', !st.ok);
  const how = { shadow: '（影子模式，只写 AI 日志）', draft: '' }[st.mode] ?? '（AI 工作模式是「关闭」，不会调用）'; // 工作模式在顶部状态条
  box.textContent = st.ok ? `AI：可以处理${how}` : `AI 不处理：${st.reason}`;
}

/** 当前打开的达人有 AI 草稿时直接显示在卡片里（和「AI 草稿」列表共用编辑内容）。正在编辑时不重画。 */
let shownDraft = '';
function renderDraft() {
  const box = $('contactDraft');
  const d = record ? draftOf(record.手机号) : null;
  const key = d ? `${d.id}|${d.status}|${d.error || ''}|${Math.floor((Date.now() - d.at) / 60_000)}` : '';
  if (key === shownDraft) return;
  if (box.contains(document.activeElement) && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) return;
  shownDraft = key;
  box.hidden = !d;
  box.replaceChildren(...(d ? [draftCard(d, { inContact: true })] : []));
}

/** 这位达人最近一次 AI 判断（影子模式，v0.16.0）：只是给我对照，插件没有发送也没有改表。 */
async function renderAi() {
  await renderAiStatus();
  renderDraft();
  const box = $('contactAi');
  const phone = record?.手机号 || '';
  // 有草稿时卡片里已经显示了，不再重复最近一次判断
  const a = phone && !draftOf(phone) ? (await get(KEYS.AI_STATE, {}))?.latest?.[phone] : null;
  box.hidden = !a;
  if (!a) return;
  const d = new Date(a.at);
  const when = `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const head = document.createElement('div');
  head.className = 'ai-head';
  head.textContent = `AI 判断（${a.draft ? '草稿确认' : '影子模式'}，${when}${a.draft ? '' : '，没有发送'}）：${a.action}${a.ok ? '' : '（校验没通过）'}`;
  const detail = document.createElement('div');
  detail.textContent = `意向 ${a.intent || '空'} · 阶段 ${a.stageOut || '不变'}${a.reason ? ` · ${a.reason}` : ''}`;
  const parts = [head, detail];
  if (!a.ok && a.errors?.length) parts.push(Object.assign(document.createElement('div'), { className: 'ai-bad', textContent: a.errors.join('；') }));
  if (a.reply) parts.push(Object.assign(document.createElement('div'), { className: 'ai-reply', textContent: `${a.ok ? '会回复' : 'AI 写的'}：${a.reply}` }));
  box.replaceChildren(...parts);
}

/** 人工跟进中：显示到什么时候，可以一键结束。 */
async function renderTakeover() {
  const box = $('contactTakeover');
  const phone = record?.手机号 || '';
  const t = phone ? (await getCoopState()).takeover[phone] : null;
  const active = t && (!t.until || t.until > Date.now());
  box.hidden = !active;
  if (active) $('contactTakeoverText').textContent = takeoverText(t.until);
}

$('btnResumeContact').addEventListener('click', async () => {
  if (!record?.手机号) return;
  try {
    const res = await withTimeout(chrome.runtime.sendMessage({ type: 'coop:resume', phone: record.手机号 }), 30_000, '后台没有响应');
    if (!res?.ok) throw new Error(res?.error || '后台没有响应');
    recordsCache.at = 0;
    $('contactHint').textContent = '已结束人工跟进';
    await refresh();
  } catch (err) {
    $('contactHint').textContent = `恢复失败：${err.message}`;
  }
});

// 打开一个对话时扫描一次聊天历史（后台同一号码 24 小时一次，v0.18.0）
const scannedPhones = new Set();
function scanOnOpen(phone) {
  if (!phone || scannedPhones.has(phone)) return;
  scannedPhones.add(phone);
  withTimeout(chrome.runtime.sendMessage({ type: 'history:scan', phone }), 90_000, '后台没有响应')
    .then((res) => {
      if (res?.ok && res.labels?.length) $('contactHint').textContent = `聊天记录里找到${res.labels.join('、')}，已放进「待我审核」`;
    })
    .catch((err) => log.warn('扫描聊天历史失败', err.message));
}

async function contactCall(type, data = {}) {
  const res = await withTimeout(chrome.runtime.sendMessage({ type, ...data }), 120_000, '后台没有响应');
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  return res;
}

async function withBusy(btn, fn) {
  btn.disabled = true;
  busy = true;
  try {
    await fn();
  } catch (err) {
    $('contactHint').textContent = `${btn.textContent}失败：${err.message}`;
  } finally {
    busy = false;
    btn.disabled = false;
    recordsCache.at = 0;
  }
}

$('btnExplain').addEventListener('click', (e) =>
  withBusy(e.currentTarget, async () => {
    if (!record) return;
    if (await startExplain(record.手机号, record.客户名)) $('contactHint').textContent = `合作阶段已改为「${coop.manual}」`;
  }),
);
$('btnSignupClaim').addEventListener('click', (e) =>
  withBusy(e.currentTarget, async () => {
    if (!record) return;
    const res = await contactCall('coop:review', { phone: record.手机号, item: 'signup', action: 'claim' });
    if (res.local?.length) notifyLocal(res.local);
    $('contactHint').textContent = '报名审核已改为「待审核」，在「待办」→「待我审核」里确认';
  }),
);
$('btnAiNow').addEventListener('click', (e) =>
  withBusy(e.currentTarget, async () => {
    if (!record) return;
    $('contactHint').textContent = 'AI 正在看…';
    const res = await contactCall('ai:now', { phone: record.手机号 });
    $('contactHint').textContent =
      res.kind === 'init' ? (res.ok ? 'AI 补判好了，在「待办」→「阶段补判」里确认' : `AI 补判没成功：${res.reason}`) : res.kind === 'draft' ? (res.draft ? 'AI 看完了，结果在上面' : 'AI 看完了：现在不用回复') : 'AI 看完了（影子模式，结果在「更多」里）';
    shownDraft = '';
  }),
);

// ---------- 给 AI 的指令和备注（v0.18.1） ----------

let notePhone = ''; // 备注框现在显示的是谁的（换了对话才重新读，正在编辑时不覆盖）
async function renderAiAsk() {
  const s = await getSettings();
  const box = $('contactAiAsk');
  box.hidden = !s.aiEnabled;
  if (box.hidden || notePhone === record.手机号) return;
  notePhone = record.手机号;
  $('aiInstruction').value = '';
  $('aiNote').value = '';
  $('aiNoteState').textContent = '';
  try {
    const res = await contactCall('ai:getNote', { phone: record.手机号 });
    if (notePhone === record?.手机号) $('aiNote').value = res.note || '';
  } catch (err) {
    $('aiNoteState').textContent = `读不到备注：${err.message}`;
  }
}

$('btnAiInstruct').addEventListener('click', (e) =>
  withBusy(e.currentTarget, async () => {
    if (!record) return;
    const instruction = $('aiInstruction').value.trim();
    if (!instruction) {
      $('contactHint').textContent = '先写一句给 AI 的指令';
      return;
    }
    $('contactHint').textContent = 'AI 正在写…';
    const res = await contactCall('ai:instruct', { phone: record.手机号, instruction });
    $('aiInstruction').value = '';
    $('contactHint').textContent = res.draft?.kind === 'reply' ? 'AI 写好了，草稿在上面：确认后再发送' : 'AI 没写草稿，原因在上面「需要你处理」里';
    shownDraft = ''; // 草稿列表在 storage 变化时自己刷新
  }),
);

async function saveNote(btn, note) {
  await withBusy(btn, async () => {
    if (!record) return;
    const res = await contactCall('ai:setNote', { phone: record.手机号, note });
    $('aiNote').value = res.note || '';
    $('aiNoteState').textContent = res.note ? '已保存' : '已清空';
  });
}
$('btnAiNoteSave').addEventListener('click', (e) => saveNote(e.currentTarget, $('aiNote').value));
$('btnAiNoteClear').addEventListener('click', (e) => {
  if ($('aiNote').value.trim() && !confirm('清空给这位达人的 AI 备注？')) return;
  saveNote(e.currentTarget, '');
});
$('aiNote').addEventListener('input', () => {
  $('aiNoteState').textContent = '没保存';
});

$('btnAddContact').addEventListener('click', () => addContact().catch((err) => log.error('添加客户失败', err)));
ds.onChange(() => {
  recordsCache.at = 0;
  refresh();
});
document.addEventListener('visibilitychange', () => refresh());
document.addEventListener('wa-tab', (e) => e.detail === 'tabChat' && refresh());
setInterval(refresh, POLL_MS);
refresh();

// 草稿变了（发送、作废、新草稿）：马上更新卡片
document.addEventListener('wa-drafts-changed', () => {
  shownDraft = '';
  renderDraft();
});
