// 侧边栏「报表」页：按天统计新建联、跟进、回复、回复率、新增成交（数据来自 shared/events.js 的发送日志）；
// 下面是「待我审核」三个关卡：现在等着的个数、这段时间审完的个数和平均等了多久（v0.15.0）。
import { listEvents, buildReport, gateStats, dayKey, daysBetween, REPORT_COLUMNS } from '../shared/events.js';
import { draftStats, DRAFT_EVENT } from '../shared/ai-drafts.js';
import { toCSV } from '../shared/csv.js';
import * as ds from '../datasource/index.js';
import { DEAL_STAGE, COOP } from '../datasource/index.js';
import { getCoopState } from '../shared/coop-state.js';
import { waited } from './review.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('报表');
const $ = (id) => document.getElementById(id);

const tabs = [...document.querySelectorAll('.tabs button')];
let lastReport = null;

function showTab(id) {
  for (const b of tabs) b.classList.toggle('active', b.dataset.tab === id);
  for (const b of tabs) $(b.dataset.tab).hidden = b.dataset.tab !== id;
  if (id === 'tabReport') refresh();
}
for (const b of tabs) b.addEventListener('click', () => showTab(b.dataset.tab));

/** 当前选择的日期范围 { from, to }（YYYY-MM-DD，含两端）。 */
function currentRange() {
  const mode = document.querySelector('input[name="reportRange"]:checked')?.value || '7';
  if (mode === 'custom') {
    let from = $('reportFrom').value;
    let to = $('reportTo').value;
    if (!from || !to) return null;
    if (from > to) [from, to] = [to, from];
    return { from, to };
  }
  const days = Number(mode);
  const start = new Date();
  start.setDate(start.getDate() - (days - 1));
  return { from: dayKey(start.getTime()), to: dayKey() };
}

function cell(tr, value, { zeroDim = true } = {}) {
  const td = document.createElement('td');
  td.textContent = String(value);
  if (zeroDim && (value === 0 || value === '—')) td.classList.add('zero');
  tr.append(td);
}

function renderRow(target, row, short = true) {
  const tr = document.createElement('tr');
  cell(tr, short && row.日期 !== '合计' ? row.日期.slice(5) : row.日期, { zeroDim: false });
  for (const col of REPORT_COLUMNS.slice(1)) cell(tr, row[col], { zeroDim: row.日期 !== '合计' });
  target.append(tr);
}

async function refresh() {
  if ($('tabReport').hidden) return;
  const range = currentRange();
  const body = $('reportBody');
  const foot = $('reportFoot');
  if (!range) {
    body.replaceChildren();
    foot.replaceChildren();
    lastReport = null;
    return;
  }
  const events = await listEvents(range.from, range.to);
  const report = buildReport(events, range.from, range.to, { dealStage: DEAL_STAGE });
  const gates = gateStats(events, range.from, range.to, COOP.gates);
  const days = new Set(daysBetween(range.from, range.to));
  const drafts = draftStats(events, (ev) => days.has(dayKey(ev.at)));
  lastReport = { ...report, ...range, gates, drafts };
  body.replaceChildren();
  foot.replaceChildren();
  // 最新的一天在上面
  for (const row of [...report.rows].reverse()) renderRow(body, row);
  renderRow(foot, report.total);
  await renderGates(gates);
  const tr = document.createElement('tr');
  for (const k of Object.values(DRAFT_EVENT)) cell(tr, drafts[k]);
  $('draftStatsBody').replaceChildren(tr);
}

/** 关卡统计：正在等的个数（当前数据表）、最久的等了多久、这段时间审完的个数和平均等待。 */
async function renderGates(gates) {
  const [records, coop] = await Promise.all([ds.listAll(), getCoopState()]);
  const now = Date.now();
  const tbody = $('gateBody');
  tbody.replaceChildren();
  for (const gate of COOP.gates) {
    const waiting = records.filter((r) => r.合作阶段 === gate);
    const ages = waiting.map((r) => coop.stageAt[r.手机号]).filter((s) => s && s.stage === gate).map((s) => now - s.at);
    const tr = document.createElement('tr');
    cell(tr, gate, { zeroDim: false });
    cell(tr, waiting.length);
    cell(tr, ages.length ? waited(Math.max(...ages)) : '—');
    cell(tr, gates[gate].done);
    cell(tr, gates[gate].avgWaitMs === null ? '—' : waited(gates[gate].avgWaitMs));
    tbody.append(tr);
  }
}

function exportCsv() {
  if (!lastReport) return;
  const rows = [[...REPORT_COLUMNS], ...lastReport.rows.map((r) => REPORT_COLUMNS.map((c) => r[c])), REPORT_COLUMNS.map((c) => lastReport.total[c])];
  rows.push([], ['关卡', '审完个数', '平均等待（分钟）']);
  for (const gate of COOP.gates) {
    const g = lastReport.gates[gate];
    rows.push([gate, g.done, g.avgWaitMs === null ? '' : Math.round(g.avgWaitMs / 60_000)]);
  }
  rows.push([], ['AI 草稿', ...Object.values(DRAFT_EVENT)], ['', ...Object.values(DRAFT_EVENT).map((k) => lastReport.drafts[k])]);
  // UTF-8 带 BOM：Excel 打开不乱码
  const blob = new Blob(['﻿' + toCSV(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `建联报表-${lastReport.from}_${lastReport.to}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  log.step('导出报表', { result: `${lastReport.from} ~ ${lastReport.to}，${lastReport.rows.length} 天` });
}

for (const r of document.querySelectorAll('input[name="reportRange"]')) {
  r.addEventListener('change', () => {
    const custom = r.value === 'custom' && r.checked;
    $('customRange').hidden = !custom;
    if (custom && !$('reportFrom').value) {
      const start = new Date();
      start.setDate(start.getDate() - 13);
      $('reportFrom').value = dayKey(start.getTime());
      $('reportTo').value = dayKey();
    }
    refresh().catch((err) => log.error('刷新报表失败', err));
  });
}
for (const id of ['reportFrom', 'reportTo']) $(id).addEventListener('change', () => refresh().catch((err) => log.error('刷新报表失败', err)));
$('btnReportExport').addEventListener('click', exportCsv);

// 有新日志时自动刷新（只在报表页打开时）
let timer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.keys(changes).some((k) => k.startsWith('events'))) return;
  clearTimeout(timer);
  timer = setTimeout(() => refresh().catch((err) => log.error('刷新报表失败', err)), 300);
});
