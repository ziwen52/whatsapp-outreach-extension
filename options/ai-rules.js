// 设置页「AI 规则」（v0.16.0）：判断规则、回复规则（按阶段分节，版本和回退）、回复内容校验开关、测试对话框、测试用例、AI 日志。
// 真正调用 AI 在后台（ai:runTest）；这里不联网。测试计入每日上限和 token，不写数据表、不发消息。
import { KEYS, getSettings, saveSettings, onKeyChanged } from '../shared/storage.js';
import { getRules, saveRules, restoreRules } from '../shared/ai-rules.js';
import { FIXED_RULES, AI_STAGES, sectionCoverage, parseConversation, intentsUnset, fmtTime } from '../shared/ai-reply.js';
import { intentOptions, INTENT_UNKNOWN } from '../datasource/index.js';
import { normalizeBrand } from '../shared/scripts.js';
import { getImage } from '../shared/images.js';
import { toCSV } from '../shared/csv.js';
import { withTimeout } from '../content/drivers/common.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('设置');
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null && c !== false) node.append(c);
  return node;
};
const call = async (type, payload = {}, ms = 30_000) => {
  const res = await withTimeout(chrome.runtime.sendMessage({ type, ...payload }), ms, '后台没有响应');
  if (!res?.ok) throw new Error(res?.error || '后台没有响应');
  if (res.error) throw new Error(res.error);
  return res;
};
const RUN_TIMEOUT = 150_000; // 两次尝试 × 超时 + 读聊天
const caseResults = new Map(); // 用例 id → 上次结果（只在这个页面里）

// ---------- 规则 ----------

function renderCoverage() {
  const cov = sectionCoverage($('aiReplyRules').value);
  const box = $('aiCoverage');
  box.replaceChildren(
    el('div', { className: cov.general ? 'ok' : 'miss', textContent: `${cov.general ? '✔' : '缺'} 通用` }),
    ...cov.stages.map((s) => el('div', { className: s.has ? 'ok' : 'miss', textContent: `${s.has ? '✔' : '缺'} ${s.stage}` })),
    ...cov.removed.map((name) => el('div', { className: 'miss', textContent: `！${name}（v0.18.0 删掉的阶段，内容保留但不会发给 AI：请合并进「## 收集资料」后删掉这一节）` })),
    ...cov.unknown.map((name) => el('div', { className: 'unknown', textContent: `？${name}（不是合作阶段，不会发给 AI）` })),
  );
}

function renderVersion(rules) {
  $('aiRulesVersion').textContent = rules.version ? `当前版本 ${rules.version}（${fmtTime(rules.savedAt)} 保存）` : '还没保存过（显示的是示例规则）';
  const sel = $('aiRulesHistory');
  sel.replaceChildren(
    el('option', { value: '', textContent: rules.history.length ? '历史版本…' : '没有历史版本' }),
    ...[...rules.history].reverse().map((h) => el('option', { value: String(h.version), textContent: `版本 ${h.version} · ${fmtTime(h.savedAt)}${h.restoredFrom ? `（回退自 ${h.restoredFrom}）` : ''}` })),
  );
  $('btnRulesRestore').disabled = !rules.history.length;
}

async function loadRules() {
  const rules = await getRules();
  $('aiJudgeRules').value = rules.judge;
  $('aiReplyRules').value = rules.reply;
  renderVersion(rules);
  renderCoverage();
}

async function loadChecks() {
  const s = await getSettings();
  $('aiBlockUrls').checked = s.aiBlockUrls !== false;
  $('aiCheckBanned').checked = Boolean(s.aiCheckBanned);
  $('aiBannedWords').value = s.aiBannedWords || '';
  $('aiCheckMoney').checked = Boolean(s.aiCheckMoney);
  $('aiCheckLength').checked = Boolean(s.aiCheckLength);
  $('aiMaxReplyChars').value = s.aiMaxReplyChars || 600;
}

function rulesResult(text, ok) {
  const r = $('aiRulesResult');
  r.hidden = false;
  r.textContent = text;
  r.className = `result ${ok ? 'ok' : 'bad'}`;
}

$('aiReplyRules').addEventListener('input', renderCoverage);
$('btnRulesSave').addEventListener('click', async () => {
  try {
    const max = Math.floor(Number($('aiMaxReplyChars').value));
    if ($('aiCheckLength').checked && !(max >= 20 && max <= 5000)) throw new Error('回复长度上限要在 20~5000 之间');
    await saveSettings({
      aiBlockUrls: $('aiBlockUrls').checked,
      aiCheckBanned: $('aiCheckBanned').checked,
      aiBannedWords: $('aiBannedWords').value,
      aiCheckMoney: $('aiCheckMoney').checked,
      aiCheckLength: $('aiCheckLength').checked,
      aiMaxReplyChars: max >= 20 ? max : 600,
    });
    const res = await saveRules({ judge: $('aiJudgeRules').value, reply: $('aiReplyRules').value });
    renderVersion(await getRules());
    log.step('保存 AI 规则', { result: res.changed ? `版本 ${res.version}` : `内容没变（版本 ${res.version}），校验设置已保存` });
    rulesResult(res.changed ? `已保存为版本 ${res.version}。` : '规则内容没变，校验设置已保存。', true);
  } catch (err) {
    rulesResult(`保存失败：${err.message}`, false);
  }
});
$('btnRulesRestore').addEventListener('click', async () => {
  const v = $('aiRulesHistory').value;
  if (!v) return rulesResult('先在下拉里选一个历史版本。', false);
  if (!confirm(`把规则换回版本 ${v}？会存成一个新版本，现在的内容仍然留在历史里。`)) return;
  try {
    const res = await restoreRules(Number(v));
    await loadRules();
    log.step('回退 AI 规则', { result: `版本 ${v} → 新版本 ${res.version}` });
    rulesResult(`已回退：版本 ${v} 的内容存成了版本 ${res.version}。`, true);
  } catch (err) {
    rulesResult(`回退失败：${err.message}`, false);
  }
});

// ---------- 测试对话框 ----------

async function fillSelects() {
  const s = await getSettings();
  const keep = (id) => $(id).value;
  const opts = (id, list, value) => {
    const sel = $(id);
    sel.replaceChildren(...list.map(([v, t]) => el('option', { value: v, textContent: t })));
    if (list.some(([v]) => v === value)) sel.value = value;
  };
  const intents = intentOptions(s);
  opts('aiTestStage', AI_STAGES.map((x) => [x, x]), keep('aiTestStage'));
  opts('aiTestIntent', intents.map((x) => [x, x]), keep('aiTestIntent') || INTENT_UNKNOWN);
  opts('aiTestBrand', [['', '（不选品牌）'], ...(s.brands || []).map(normalizeBrand).filter((b) => b.name).map((b) => [b.name, `${b.name}${b.signupLink ? '' : '（没填报名链接）'}`])], keep('aiTestBrand'));
  opts('aiCaseIntent', [['', '意向不限'], ...intents.map((x) => [x, x])], keep('aiCaseIntent'));
  opts('aiLogStage', [['', '全部阶段'], ...AI_STAGES.map((x) => [x, x])], keep('aiLogStage'));
  $('aiIntentWarn').hidden = !intentsUnset(s);
}

function line(label, value, cls = '') {
  return el('div', { className: cls }, el('b', { textContent: `${label}：` }), value);
}

async function thumbs(detail) {
  const box = el('div', { className: 'ai-thumbs' });
  for (const d of detail || []) {
    for (const id of d.images || []) {
      const rec = await getImage(id).catch(() => null);
      if (rec?.blob) box.append(el('img', { src: URL.createObjectURL(rec.blob), title: `${d.id} ${d.name}` }));
    }
  }
  return box;
}

async function renderResult(r) {
  const box = $('aiRunResult');
  box.hidden = false;
  const out = r.out || {};
  box.replaceChildren(
    el(
      'div',
      { className: 'ai-box' },
      line('结果', `${r.final.action}${r.ok ? '' : '（校验没通过，按转人工处理）'}`, r.ok ? 'good' : 'bad'),
      line('耗时 / token', `${(r.ms / 1000).toFixed(1)} 秒 · 输入 ${r.usage?.input ?? 0} / 输出 ${r.usage?.output ?? 0}${r.attempts > 1 ? ` · 重试了 ${r.attempts - 1} 次` : ''} · 规则版本 ${r.rulesVersion}${r.model ? ` · ${r.model}` : ''}`),
      r.errors.length ? el('div', { className: 'bad' }, el('b', { textContent: '校验没通过：' }), el('ul', {}, ...r.errors.map((e) => el('li', { textContent: e })))) : line('校验', '全部通过', 'good'),
      r.out ? line('AI 判断', `意向 ${out.intent || '空'} · 阶段 ${out.stage || '不变'} · action ${out.action || '空'}${out.received_date ? ` · 收货日期 ${out.received_date}` : ''}${out.revisit_days != null ? ` · ${out.revisit_days} 天后再看` : ''}`) : null,
      r.out?.reason ? line('理由', out.reason) : null,
      r.final.reply ? el('div', {}, el('b', { textContent: '最终回复（已替换占位符）：' }), el('div', { className: 'final', textContent: r.final.reply })) : out.reply ? el('div', {}, el('b', { textContent: 'AI 写的回复（没通过，不会用）：' }), el('pre', { textContent: out.reply })) : null,
      r.imagesDetail?.length ? el('div', {}, el('b', { textContent: `选中的图片：${r.imagesDetail.map((d) => `${d.id} ${d.name}`).join('、')}` }), await thumbs(r.imagesDetail)) : null,
      el('details', {}, el('summary', { textContent: 'AI 原始输出' }), el('pre', { textContent: r.text || '（空）' }), r.reasoning ? el('div', {}, el('b', { textContent: '思考内容：' }), el('pre', { textContent: r.reasoning })) : null),
      el('details', {}, el('summary', { textContent: '这次实际发给 AI 的完整材料' }), el('b', { textContent: 'system：' }), el('pre', { textContent: r.material.system }), el('b', { textContent: 'user：' }), el('pre', { textContent: r.material.user })),
    ),
  );
}

function testInput() {
  const parsed = parseConversation($('aiTestConv').value);
  if (parsed.error) throw new Error(parsed.error);
  return { stage: $('aiTestStage').value, intent: $('aiTestIntent').value, brand: $('aiTestBrand').value, messages: parsed.messages };
}

async function runOne(input) {
  const res = await call('ai:runTest', input, RUN_TIMEOUT);
  return res.result;
}

$('btnAiRun').addEventListener('click', async () => {
  const btn = $('btnAiRun');
  btn.disabled = true;
  $('aiRunStatus').textContent = '正在调用 AI……';
  try {
    const r = await runOne(testInput());
    await renderResult(r);
    $('aiRunStatus').textContent = '';
  } catch (err) {
    $('aiRunStatus').textContent = `运行失败：${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$('btnAiLoadChat').addEventListener('click', async () => {
  $('aiRunStatus').textContent = '正在读取 WhatsApp 里打开的对话……';
  try {
    const { chat } = await call('ai:loadCurrentChat', {}, 70_000);
    const msgs = chat.messages.filter((m) => m.text || m.type !== 'chat');
    const MEDIA = { image: '[图片]', video: '[视频]', ptv: '[视频]', gif: '[视频]', audio: '[语音]', ptt: '[语音]', document: '[文件]', sticker: '[贴纸]' };
    const label = (m) => (m.type === 'chat' ? '' : `${MEDIA[m.type] || `[${m.type}]`} `);
    $('aiTestConv').value = msgs.map((m) => `${m.fromMe ? '我' : '达人'}: ${label(m)}${String(m.text || '').replace(/\n/g, ' ')}`).join('\n');
    if (AI_STAGES.includes(chat.stage)) $('aiTestStage').value = chat.stage;
    if (chat.intent && [...$('aiTestIntent').options].some((o) => o.value === chat.intent)) $('aiTestIntent').value = chat.intent;
    if ([...$('aiTestBrand').options].some((o) => o.value === chat.brand)) $('aiTestBrand').value = chat.brand;
    const notes = [!chat.inTable && '这个号码不在数据表里', chat.stage && !AI_STAGES.includes(chat.stage) && `合作阶段是「${chat.stage}」，真实消息不会交给 AI`, msgs.length && msgs.at(-1).fromMe && '最后一条是你发的'].filter(Boolean);
    $('aiRunStatus').textContent = `已载入 ${chat.name || '对话'} 的最近 ${msgs.length} 条消息。${notes.join('；')}`;
  } catch (err) {
    $('aiRunStatus').textContent = `载入失败：${err.message}`;
  }
});

// ---------- 测试用例 ----------

async function renderCases() {
  const { items } = await call('ai:getTests');
  const body = $('aiCaseList');
  body.replaceChildren(
    ...items.map((t) => {
      const r = caseResults.get(t.id);
      const expect = [t.expectAction && `action ${t.expectAction}`, t.expectIntent && `意向 ${t.expectIntent}`].filter(Boolean).join(' · ') || '（不限）';
      const result = !r ? '' : r.error ? `出错：${r.error}` : `${r.final.action} · ${r.out?.intent || '空'}${r.match ? ' ✔' : ' ✘ 和期望不一致'}`;
      return el(
        'tr',
        {},
        el('td', { textContent: t.name }),
        el('td', { textContent: t.stage }),
        el('td', { textContent: expect }),
        el('td', { className: r && !r.match ? 'bad' : '', textContent: result, style: r && !r.match ? 'color:#c0392b' : '' }),
        el(
          'td',
          {},
          el('button', { type: 'button', className: 'secondary small', textContent: '载入', onclick: () => loadCase(t) }),
          ' ',
          el('button', { type: 'button', className: 'remove', textContent: '删除', onclick: async () => {
            if (!confirm(`删除用例「${t.name}」？`)) return;
            await call('ai:deleteTest', { id: t.id });
            caseResults.delete(t.id);
            renderCases();
          } }),
        ),
      );
    }),
  );
  if (!items.length) body.append(el('tr', {}, el('td', { colSpan: 5, className: 'hint', textContent: '还没有用例：在测试对话框里写好对话，填名称和期望后保存。' })));
  return items;
}

function loadCase(t) {
  if (AI_STAGES.includes(t.stage)) $('aiTestStage').value = t.stage;
  if (t.intent) $('aiTestIntent').value = t.intent;
  $('aiTestBrand').value = [...$('aiTestBrand').options].some((o) => o.value === t.brand) ? t.brand : '';
  $('aiTestConv').value = t.conversation;
  $('aiCaseName').value = t.name;
  $('aiCaseAction').value = t.expectAction;
  $('aiCaseIntent').value = t.expectIntent;
}

$('btnCaseSave').addEventListener('click', async () => {
  try {
    const parsed = parseConversation($('aiTestConv').value);
    if (parsed.error) throw new Error(parsed.error);
    const name = $('aiCaseName').value.trim();
    if (!name) throw new Error('请填写用例名称');
    const { items } = await call('ai:getTests');
    const same = items.find((x) => x.name === name);
    if (same && !confirm(`已有同名用例「${name}」，覆盖它？`)) return;
    await call('ai:saveTest', { test: { id: same?.id, name, stage: $('aiTestStage').value, intent: $('aiTestIntent').value, brand: $('aiTestBrand').value, conversation: $('aiTestConv').value, expectAction: $('aiCaseAction').value, expectIntent: $('aiCaseIntent').value } });
    $('aiCaseStatus').textContent = `已保存用例「${name}」。`;
    renderCases();
  } catch (err) {
    $('aiCaseStatus').textContent = `保存失败：${err.message}`;
  }
});

$('btnCaseRunAll').addEventListener('click', async () => {
  const btn = $('btnCaseRunAll');
  const { items } = await call('ai:getTests');
  if (!items.length) return ($('aiCaseStatus').textContent = '还没有用例。');
  if (!confirm(`重跑全部 ${items.length} 个用例？每个用例调用一次 AI（失败时重试一次），计入每日上限和 token。`)) return;
  btn.disabled = true;
  let bad = 0;
  for (const [i, t] of items.entries()) {
    $('aiCaseStatus').textContent = `正在跑第 ${i + 1} / ${items.length} 个：${t.name}`;
    try {
      const parsed = parseConversation(t.conversation);
      if (parsed.error) throw new Error(parsed.error);
      const r = await runOne({ stage: t.stage, intent: t.intent, brand: t.brand, messages: parsed.messages });
      const match = (!t.expectAction || r.final.action === t.expectAction) && (!t.expectIntent || r.out?.intent === t.expectIntent);
      caseResults.set(t.id, { ...r, match });
      if (!match) bad++;
    } catch (err) {
      caseResults.set(t.id, { error: err.message, match: false });
      bad++;
      if (/上限|没有开启|没有同意/.test(err.message)) break;
    }
    await renderCases();
  }
  btn.disabled = false;
  $('aiCaseStatus').textContent = bad ? `跑完了：${bad} 个和期望不一致（标红）。` : '跑完了：全部和期望一致。';
  log.step('AI 用例全部重跑', { result: `${items.length} 个，不一致 ${bad} 个` });
});

// ---------- AI 日志 ----------

let logItems = [];
function filtered() {
  const action = $('aiLogAction').value;
  const stage = $('aiLogStage').value;
  const bad = $('aiLogBad').checked;
  const source = $('aiLogSource').value;
  const edited = $('aiLogEdited').checked;
  return logItems.filter((e) => (!action || e.finalAction === action) && (!stage || e.stage === stage) && (!bad || !e.ok) && (!source || e.source === source) && (!edited || e.edited));
}

function renderLog() {
  const list = filtered();
  $('aiLogCount').textContent = `共 ${logItems.length} 条，显示 ${Math.min(list.length, 200)} 条`;
  $('aiLogList').replaceChildren(
    ...list
      .slice(-200)
      .reverse()
      .map((e) =>
        el(
          'div',
          { className: 'entry' },
          el(
            'div',
            { className: 'meta' },
            `${fmtTime(e.at)} · ${e.source}${e.phone4 ? ` · 尾号 ${e.phone4}` : ''}${e.name ? ` · ${e.name}` : ''} · ${e.stage} · 规则 v${e.rulesVersion} · ${(Number(e.ms || 0) / 1000).toFixed(1)} 秒 · ${e.tokens?.input ?? 0}/${e.tokens?.output ?? 0} tokens`,
          ),
          el('div', {}, el('span', { className: `tag${e.ok ? '' : ' bad'}`, textContent: e.finalAction }), `意向 ${e.intent || '空'} · 阶段 ${e.stageOut || '不变'}${e.receivedDate ? ` · 收货 ${e.receivedDate}` : ''}${e.reason ? ` · ${e.reason}` : ''}`),
          e.instruction ? el('div', { className: 'meta', textContent: `我的指令：${e.instruction}` }) : null,
          e.note ? el('div', { className: 'meta', textContent: `备注：${e.note}` }) : null,
          e.lastMsg ? el('div', { className: 'meta', textContent: `达人：${e.lastMsg}` }) : null,
          e.reply ? el('div', { textContent: `${e.edited ? 'AI 原文' : '回复'}：${e.reply}` }) : e.aiReply ? el('div', { className: 'meta', textContent: `AI 写的（没通过）：${e.aiReply}` }) : null,
          e.edited && e.sentText ? el('div', { className: 'sent-edited', textContent: `我实际发出的：${e.sentText}` }) : null,
          e.outcome ? el('div', { className: 'meta' }, el('span', { className: `tag outcome${/作废|替换|失败/.test(e.outcome) ? ' bad' : ''}`, textContent: e.outcome }), `${e.applied?.length ? ` 应用：${e.applied.join('，')}` : ''}${e.outcomeReason ? ` · ${e.outcomeReason}` : ''}`) : null,
          e.errors?.length ? el('div', { className: 'meta', style: 'color:#c0392b', textContent: `校验：${e.errors.join('；')}` }) : null,
        ),
      ),
  );
  if (!list.length) $('aiLogList').append(el('p', { className: 'hint', textContent: '没有记录。' }));
}

async function loadLog() {
  logItems = (await call('ai:getLog')).items || [];
  renderLog();
}

// 防止 Excel 把 = + - @ 开头的内容当成公式
const cell = (v) => {
  const s = v == null ? '' : String(v);
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
};
$('btnAiLogExport').addEventListener('click', () => {
  const list = filtered();
  if (!list.length) return alert('没有可以导出的记录。');
  const head = ['时间', '来源', '尾号', '客户名', '阶段', '达人最新消息', 'AI 意向', 'AI 建议阶段', 'AI action', '最终 action', '理由', 'AI 原文（最终回复）', '我实际发出的', '我改过', '结果', '结果说明', '应用的建议', 'AI 写的回复（未处理）', '图片', '收货日期', '回访天数', '校验通过', '校验问题', '规则版本', '耗时(秒)', '输入 tokens', '输出 tokens', '模型', '我的指令', '备注'];
  const rows = list.map((e) => [fmtTime(e.at), e.source, e.phone4, e.name, e.stage, e.lastMsg, e.intent, e.stageOut, e.action, e.finalAction, e.reason, e.reply, e.sentText || '', e.edited ? '是' : '', e.outcome || '', e.outcomeReason || '', (e.applied || []).join('，'), e.aiReply, (e.images || []).join(' '), e.receivedDate, e.revisitDays ?? '', e.ok ? '是' : '否', (e.errors || []).join('；'), e.rulesVersion, (Number(e.ms || 0) / 1000).toFixed(1), e.tokens?.input ?? '', e.tokens?.output ?? '', e.model, e.instruction || '', e.note || ''].map(cell));
  const blob = new Blob(['﻿' + toCSV([head, ...rows])], { type: 'text/csv;charset=utf-8' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `AI日志-${fmtTime(Date.now()).replace(/[: ]/g, '-')}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  log.step('导出 AI 日志', { result: `${list.length} 条` });
});
$('btnAiLogClear').addEventListener('click', async () => {
  if (!confirm('清空全部 AI 日志？清空后不能恢复。')) return;
  await call('ai:clearLog');
  await loadLog();
});
for (const id of ['aiLogAction', 'aiLogStage', 'aiLogSource', 'aiLogBad', 'aiLogEdited']) $(id).addEventListener('change', renderLog);

// ---------- 启动 ----------

$('aiFixedRules').replaceChildren(...FIXED_RULES.map((r) => el('li', { textContent: r })));
(async () => {
  try {
    await Promise.all([loadRules(), loadChecks(), fillSelects()]);
    await renderCases();
    await loadLog();
  } catch (err) {
    log.error('AI 规则页面加载失败', err);
  }
})();
onKeyChanged(KEYS.SETTINGS, () => fillSelects().catch((err) => log.error(err)));
onKeyChanged(KEYS.AI_LOG, () => loadLog().catch((err) => log.error(err)));
