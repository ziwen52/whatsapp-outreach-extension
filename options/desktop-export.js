// 设置页最上方「导出到桌面端」：先统计每类数据有多少条，确认后打包成 .zip 下载（格式见 shared/desktop-export.js 和 zip 里的 FORMAT.md）。
// 只读数据、不改动任何东西；日志只记各类数量，不记号码和内容。
import { collectExportData, buildExport } from '../shared/desktop-export.js';
import { zipFiles } from '../shared/zip.js';
import { dayKey } from '../shared/events.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('导出到桌面端');
const $ = (id) => document.getElementById(id);
let prepared = null; // { files, counts }

const ROWS = [
  ['creators', '数据表记录（不含收件地址）'],
  ['templates', '话术'],
  ['templateImages', '话术图片'],
  ['brands', '品牌'],
  ['brandImages', '品牌示意图'],
  ['blacklist', '黑名单号码'],
  ['refusalKeywords', '拒绝词'],
  ['settings', '设置项（不含 API Key、飞书凭证）'],
  ['events', '发送日志事件'],
];

function showCounts(counts) {
  const body = $('exportCounts');
  body.replaceChildren(
    ...ROWS.map(([k, label]) => {
      const tr = document.createElement('tr');
      tr.append(Object.assign(document.createElement('td'), { textContent: label }), Object.assign(document.createElement('td'), { textContent: `${counts[k]} 条` }));
      return tr;
    }),
  );
}

async function prepare() {
  prepared = null;
  $('btnExportConfirm').disabled = true;
  $('exportCounts').replaceChildren();
  $('exportStatus').textContent = '正在统计……（使用飞书电子表格时要先读取表格，可能需要几秒）';
  $('exportDialog').showModal();
  try {
    prepared = buildExport(await collectExportData());
    showCounts(prepared.counts);
    $('exportStatus').textContent = `确认下面的数量无误后点「确认导出」。${prepared.counts.missingImages ? `另有 ${prepared.counts.missingImages} 张图片在本机找不到，不会导出（清单里会列出编号）。` : ''}`;
    $('btnExportConfirm').disabled = false;
  } catch (err) {
    log.error('统计导出数据失败', err);
    $('exportStatus').textContent = `统计失败：${err.message}`;
  }
}

async function confirmExport() {
  if (!prepared) return;
  const btn = $('btnExportConfirm');
  btn.disabled = true;
  $('exportStatus').textContent = '正在打包……';
  try {
    const blob = await zipFiles(prepared.files);
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: `CreatorDesk-导出-${dayKey()}.zip` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const c = prepared.counts;
    log.step('导出到桌面端', { result: `记录 ${c.creators}，话术 ${c.templates}，图片 ${c.templateImages + c.brandImages}，品牌 ${c.brands}，黑名单 ${c.blacklist}，事件 ${c.events}` });
    $('exportStatus').textContent = '已导出。请在 Creator Desk 里选择这个 .zip 导入。';
    btn.textContent = '已导出';
    $('btnExportCancel').textContent = '关闭';
  } catch (err) {
    log.error('导出到桌面端失败', err);
    $('exportStatus').textContent = `导出失败：${err.message}`;
    btn.disabled = false;
  }
}

$('btnDesktopExport').addEventListener('click', () => {
  $('btnExportConfirm').textContent = '确认导出';
  $('btnExportCancel').textContent = '取消';
  prepare();
});
$('btnExportConfirm').addEventListener('click', confirmExport);
$('btnExportCancel').addEventListener('click', () => $('exportDialog').close());
