// 从文档导入话术：.docx（vendor/mammoth.browser.min.js 转成 HTML，图片转成 data URI）、.md、.txt。
// 先统一转成「块」，再按两种格式识别成话术（导入预览里还可以逐条修改）：
//
// 推荐格式：
//   ## 话术名称（二级标题，每个二级标题是一条话术）
//   阶段：已建联, 有意向        ← 以「阶段 / 用途 / 关键词 / 品牌 / 语言 / 意图 / 备注」开头的行是属性（中英文冒号都行）
//   用途：第 2 轮跟进
//   正文……（其余文字；正文里的图片按顺序归到这条话术）
//
// 兼容我们现有的话术文档：一级标题或单独一行的加粗文字是分类，下面是两列表格（左列英文、右列中文翻译）：
//   每一行 = 一条话术：左列是发送内容，右列是备注；名称 = 分类名-序号；单元格里的图片归到这一行。
//
// 块：{ type: 'h1' | 'h2' | 'p' | 'table' | 'img', text, bold, images: [src], rows: [[{ text, images }]] }
import { PURPOSE } from '../shared/scripts.js';
import { coopOptions } from '../datasource/schema.js';

// ---------- 文档 → 块 ----------

/** 读取文件，返回块。.docx 需要页面先加载 vendor/mammoth.browser.min.js（全局 mammoth）。 */
export async function readDocument(file) {
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.docx')) {
    if (!globalThis.mammoth) throw new Error('没有加载 .docx 解析库（vendor/mammoth.browser.min.js）');
    const result = await globalThis.mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() });
    const doc = new DOMParser().parseFromString(`<body>${result.value}</body>`, 'text/html');
    return { blocks: blocksFromHtml(doc.body), messages: (result.messages || []).map((m) => m.message) };
  }
  if (name.endsWith('.doc')) throw new Error('不支持旧版 .doc 文件：请用 Word 或 WPS 另存为 .docx 后再导入');
  if (name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.txt')) {
    return { blocks: blocksFromMarkdown(await file.text()), messages: [] };
  }
  throw new Error('只支持 .docx、.md、.txt 文件（飞书文档请先导出为 .docx）');
}

/** 元素的文字（<br> 换成换行），以及里面的图片。 */
function textAndImages(el) {
  const images = [...el.querySelectorAll('img')].map((img) => img.getAttribute('src')).filter(Boolean);
  const clone = el.cloneNode(true);
  for (const br of clone.querySelectorAll('br')) br.replaceWith('\n');
  // 单元格里的多个段落之间换行
  for (const p of clone.querySelectorAll('p')) p.append('\n');
  const text = clone.textContent.replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { text, images };
}

/** 整段都是加粗文字（兼容格式的分类标题）。 */
function isBoldOnly(el) {
  const text = el.textContent.trim();
  if (!text) return false;
  const bold = [...el.querySelectorAll('strong, b')].map((b) => b.textContent).join('').trim();
  return bold === text;
}

/** mammoth 生成的 HTML → 块。 */
export function blocksFromHtml(root) {
  const blocks = [];
  for (const el of root.children) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'h1' || tag === 'h2') {
      blocks.push({ type: tag, text: el.textContent.trim() });
    } else if (/^h[3-6]$/.test(tag)) {
      blocks.push({ type: 'p', text: el.textContent.trim(), bold: true, images: [] });
    } else if (tag === 'table') {
      const rows = [...el.querySelectorAll('tr')].map((tr) => [...tr.children].filter((c) => /^t[dh]$/i.test(c.tagName)).map(textAndImages));
      blocks.push({ type: 'table', rows: rows.filter((r) => r.length) });
    } else if (tag === 'ul' || tag === 'ol') {
      for (const li of el.querySelectorAll(':scope > li')) {
        const { text, images } = textAndImages(li);
        blocks.push({ type: 'p', text: `• ${text}`, images });
      }
    } else {
      const { text, images } = textAndImages(el);
      if (!text && images.length) blocks.push({ type: 'img', images });
      else blocks.push({ type: 'p', text, bold: isBoldOnly(el) && !images.length, images });
    }
  }
  return blocks;
}

/** Markdown / 纯文本 → 块。图片只认 data: 开头的（不会去网上下载）。 */
export function blocksFromMarkdown(text) {
  const blocks = [];
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  let para = [];
  const flush = () => {
    if (!para.length) return;
    const joined = para.join('\n');
    const images = [...joined.matchAll(/!\[[^\]]*\]\((data:[^)\s]+)\)/g)].map((m) => m[1]);
    const clean = joined.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim();
    const bold = /^\*\*[^*]+\*\*$/.test(clean) || /^__[^_]+__$/.test(clean);
    if (!clean && images.length) blocks.push({ type: 'img', images });
    else blocks.push({ type: 'p', text: bold ? clean.slice(2, -2).trim() : clean, bold, images });
    para = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      blocks.push(h[1].length === 1 ? { type: 'h1', text: h[2].trim() } : h[1].length === 2 ? { type: 'h2', text: h[2].trim() } : { type: 'p', text: h[2].trim(), bold: true, images: [] });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = lines[i].trim().slice(1, -1).split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) {
          rows.push(cells.map((c) => ({ text: c.replace(/<br\s*\/?>/gi, '\n').replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim(), images: [...c.matchAll(/!\[[^\]]*\]\((data:[^)\s]+)\)/g)].map((m) => m[1]) })));
        }
        i += 1;
      }
      i -= 1;
      blocks.push({ type: 'table', rows });
      continue;
    }
    if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return blocks;
}

// ---------- 块 → 话术 ----------

const ATTRS = [
  ['stages', /^(阶段|适用阶段|stage|stages)\s*[:：]\s*(.*)$/i],
  ['purpose', /^(用途|类型|purpose|type)\s*[:：]\s*(.*)$/i],
  ['keywords', /^(关键词|关键字|keywords?)\s*[:：]\s*(.*)$/i],
  ['brands', /^(品牌|适用品牌|brands?)\s*[:：]\s*(.*)$/i],
  ['lang', /^(语言|language|lang)\s*[:：]\s*(.*)$/i],
  ['intent', /^(意图|意图描述|intent)\s*[:：]\s*(.*)$/i],
  ['note', /^(备注|note)\s*[:：]\s*(.*)$/i],
];

const splitList = (s) => String(s ?? '').split(/[,，、/;；]/).map((x) => x.trim()).filter(Boolean);

/** 「用途」文字 → { purpose, round }；认不出返回 null。customs：自定义用途名称（完全一样才算）。 */
export function parsePurpose(text, customs = []) {
  const raw = String(text ?? '').trim();
  const t = raw.toLowerCase();
  if (!t) return null;
  const own = raw.startsWith('custom:') ? raw.slice(7).trim() : raw;
  const hit = customs.find((c) => c.toLowerCase() === own.toLowerCase());
  if (hit) return { purpose: `custom:${hit}` };
  if (/回复后|after\s*repl/.test(t)) {
    const r = /第\s*([1-4一二三四])\s*次/.exec(t) || /(?:round|#)\s*([1-4])/.exec(t);
    const map = { 一: 1, 二: 2, 三: 3, 四: 4 };
    return { purpose: PURPOSE.REPLY_FOLLOW, round: r ? Number(map[r[1]] || r[1]) : 1 };
  }
  const n = /第\s*([2-5二三四五])\s*轮/.exec(t) || /round\s*([2-5])/.exec(t);
  if (n || /跟进|follow/.test(t)) {
    const map = { 二: 2, 三: 3, 四: 4, 五: 5 };
    return { purpose: PURPOSE.FOLLOWUP, round: n ? Number(map[n[1]] || n[1]) : 2 };
  }
  if (/开场|打招呼|开发信|首次|opener|greeting/.test(t)) return { purpose: PURPOSE.OPENER };
  if (/自动回复|回复|auto|reply|faq/.test(t)) return { purpose: PURPOSE.AUTOREPLY };
  if (/停留|超时|nudge/.test(t)) return { purpose: PURPOSE.NUDGE };
  if (/提醒|reminder/.test(t)) return { purpose: PURPOSE.REMINDER };
  return null;
}

/** 分类名推测用途（兼容格式没有「用途」时）；推测不出 → 阶段提醒（不会被自动发送，导入预览里再改）。 */
function purposeFromCategory(category, customs = []) {
  return parsePurpose(category, customs) || { purpose: PURPOSE.REMINDER };
}

const HEADER_WORDS = /^(english|英文|中文|中文翻译|翻译|内容|话术|备注|原文|译文|chinese|translation|script|note)$/i;

function newItem(fields) {
  return { category: '', name: '', text: '', note: '', stages: [], unknownStages: [], purpose: PURPOSE.REMINDER, round: undefined, keywords: '', brands: [], lang: '', intent: '', images: [], warnings: [], ...fields };
}

/** 把属性行写进话术；不是属性行返回 false。 */
function applyAttr(item, line, stages, customs = []) {
  for (const [key, re] of ATTRS) {
    const m = re.exec(line.trim());
    if (!m) continue;
    const value = m[2].trim();
    if (key === 'stages') {
      const list = splitList(value);
      const unknown = list.filter((s) => !stages.includes(s));
      item.stages = list.filter((s) => stages.includes(s));
      if (unknown.length) {
        item.unknownStages = unknown;
        item.warnings.push(`不认识的阶段：${unknown.join('、')}`);
      }
    } else if (key === 'purpose') {
      const p = parsePurpose(value, customs);
      if (p) Object.assign(item, { purpose: p.purpose, round: p.round });
      else item.warnings.push(`不认识的用途：${value}`);
    } else if (key === 'brands') item.brands = splitList(value);
    else item[key] = value;
    return true;
  }
  return false;
}

/**
 * 块 → 话术预览列表。返回 { items, ignored }：ignored 是没归到任何话术的段落数。
 * stages：可以用的合作阶段（设置里自定义的）；不在里面的阶段名会提示。
 */
export function parseBlocks(blocks, { stages = coopOptions(null).all, customs = [] } = {}) {
  const items = [];
  let category = '';
  let current = null; // 推荐格式里正在写的话术
  let body = [];
  let ignored = 0;
  const loose = []; // 没有任何标题时，每段当一条话术
  const finish = () => {
    if (!current) return;
    const lines = [];
    for (const b of body) {
      const rest = [];
      for (const line of b.text.split('\n')) if (!applyAttr(current, line, stages, customs)) rest.push(line);
      if (rest.join('').trim() || !b.images.length) lines.push(rest.join('\n'));
      current.images.push(...b.images);
    }
    current.text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    items.push(current);
    current = null;
    body = [];
  };
  const nextContent = (i) => blocks.slice(i + 1).find((b) => !(b.type === 'p' && !b.text && !b.images?.length));
  blocks.forEach((b, i) => {
    if (b.type === 'h1' || (b.type === 'p' && b.bold && !current && b.text.length <= 60 && ['table', 'h2'].includes(nextContent(i)?.type))) {
      finish();
      category = b.text;
      return;
    }
    if (b.type === 'h2') {
      finish();
      current = newItem({ category, name: b.text, ...purposeFromCategory(category, customs) });
      return;
    }
    if (b.type === 'table') {
      finish();
      let n = items.filter((it) => it.category === category && it.fromTable).length;
      b.rows.forEach((cells, r) => {
        const texts = cells.map((c) => c.text);
        if (r === 0 && texts.length >= 2 && texts.every((t) => HEADER_WORDS.test(t.trim()))) return; // 表头
        const images = cells.flatMap((c) => c.images);
        if (!texts.join('').trim() && !images.length) return;
        n += 1;
        items.push(
          newItem({
            category,
            name: `${category || '未分类'}-${n}`,
            text: texts[0] || '',
            note: texts.slice(1).filter(Boolean).join('\n'),
            images,
            fromTable: true,
            ...purposeFromCategory(category, customs),
          }),
        );
      });
      return;
    }
    const block = b.type === 'img' ? { text: '', images: b.images } : { text: b.text, images: b.images || [] };
    if (current) body.push(block);
    else if (block.text || block.images.length) loose.push({ ...block, category });
  });
  finish();
  if (!items.length) {
    // 没有标题也没有表格：每段文字当一条话术
    loose.forEach((b, i) => {
      if (!b.text) return;
      items.push(newItem({ category: b.category, name: `${b.category || '导入'}-${i + 1}`, text: b.text, images: b.images, ...purposeFromCategory(b.category, customs) }));
    });
  } else {
    ignored = loose.filter((b) => b.text).length;
  }
  for (const it of items) {
    if (it.images.length > 5) {
      it.warnings.push(`图片有 ${it.images.length} 张，只保留前 5 张`);
      it.images = it.images.slice(0, 5);
    }
    if (!it.text) it.warnings.push('没有正文');
    delete it.fromTable;
  }
  return { items, ignored };
}
