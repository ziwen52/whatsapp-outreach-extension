// 侧边栏「报表」页：按天统计新建联、跟进、回复、回复率、新增高意向、新增成交（数据来自 shared/events.js 的发送日志）。
import { listEvents, buildReport, dayKey, REPORT_COLUMNS } from '../shared/events.js';
import { toCSV } from '../shared/csv.js';
import { getSettings } from '../shared/storage.js';
import { tagOptions } from '../datasource/index.js';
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
  const { highIntent, dealStage } = tagOptions(await getSettings());
  const report = buildReport(await listEvents(range.from, range.to), range.from, range.to, { highIntent, dealStage });
  lastReport = { ...report, ...range };
  body.replaceChildren();
  foot.replaceChildren();
  // 最新的一天在上面
  for (const row of [...report.rows].reverse()) renderRow(body, row);
  renderRow(foot, report.total);
}

function exportCsv() {
  if (!lastReport) return;
  const rows = [[...REPORT_COLUMNS], ...lastReport.rows.map((r) => REPORT_COLUMNS.map((c) => r[c])), REPORT_COLUMNS.map((c) => lastReport.total[c])];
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
