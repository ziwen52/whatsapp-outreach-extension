// 「用 AI 整理」话术文档（不是标准格式的文档）：
//   1. 文档的块 → 纯文字（表格行写成「| 左列 | 右列 |」，图片写成〔图N〕标记，记下位置）；太长时按段落分成几份；
//   2. 每份交给后台的 AI（ai:organize），AI 只返回 JSON：名称、适用阶段、用途、关键词、意图描述、正文、备注；
//   3. 核对正文：必须能在原文里原样找到（忽略空白和引号样式差异），导入的正文取原文里的那一段，不用 AI 写的文字；
//      对不上的放进「需要核对」分类，默认跳过；
//   4. 图片按在文档里的位置分给最近的那条话术；
//   5. 结果进导入预览，由我确认后才写进话术库。
import { parsePurpose } from './docimport.js';
import { PURPOSE } from '../shared/scripts.js';

export const CHUNK_CHARS = 12000;
const MARK = /〔图(\d+)〕/g;

/** 块 → { text, images: [src] }。图片在文字里写成〔图N〕（N 从 1 开始）。 */
export function blocksToAiText(blocks) {
  const images = [];
  const mark = (src) => {
    images.push(src);
    return `〔图${images.length}〕`;
  };
  const parts = [];
  for (const b of blocks) {
    if (b.type === 'h1') parts.push(`# ${b.text}`);
    else if (b.type === 'h2') parts.push(`## ${b.text}`);
    else if (b.type === 'img') parts.push((b.images || []).map(mark).join(' '));
    else if (b.type === 'table') {
      parts.push(
        b.rows
          .map((cells) => `| ${cells.map((c) => [c.text, ...(c.images || []).map(mark)].filter(Boolean).join(' ')).join(' | ')} |`)
          .join('\n'),
      );
    } else {
      const imgs = (b.images || []).map(mark).join(' ');
      const t = [b.bold && b.text ? `**${b.text}**` : b.text, imgs].filter(Boolean).join(' ');
      if (t) parts.push(t);
    }
  }
  return { text: parts.filter(Boolean).join('\n\n'), images };
}

/** 按段落（空行）把长文字分成几份，每份不超过 max 个字（单个段落超长时整段一份）。 */
export function chunkText(text, max = CHUNK_CHARS) {
  const paras = String(text).split(/\n{2,}/);
  const chunks = [];
  let cur = '';
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > max) {
      chunks.push(cur);
      cur = '';
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

const QUOTES = { '‘': "'", '’': "'", '“': '"', '”': '"', '＂': '"', '＇': "'" };

/**
 * 归一化（去掉图片标记、空白合并成一个空格、统一引号、去掉零宽字符），并记下每个字符在原文里的位置。
 * 返回 { norm, map }：map[i] 是 norm[i] 在原文里的下标。
 */
export function normalizeWithMap(str) {
  const s = String(str ?? '');
  const marks = [];
  for (const m of s.matchAll(MARK)) marks.push([m.index, m.index + m[0].length]);
  let norm = '';
  const map = [];
  let space = false;
  let mi = 0;
  for (let i = 0; i < s.length; i += 1) {
    while (mi < marks.length && marks[mi][1] <= i) mi += 1;
    if (mi < marks.length && i >= marks[mi][0] && i < marks[mi][1]) {
      space = norm.length > 0;
      continue;
    }
    let ch = s[i];
    if (/[​-‍﻿]/.test(ch)) continue;
    if (/\s/.test(ch)) {
      space = norm.length > 0;
      continue;
    }
    if (space) {
      norm += ' ';
      map.push(i);
      space = false;
    }
    ch = QUOTES[ch] || ch;
    norm += ch;
    map.push(i);
  }
  return { norm, map };
}

/** 在原文里找 AI 给出的正文，返回原文里的 [start, end)；找不到返回 null。from：先从这个位置往后找。 */
export function locate(source, body, from = 0) {
  const want = normalizeWithMap(body).norm;
  if (!want) return null;
  let at = source.norm.indexOf(want, Math.max(0, source.norm.length && from));
  if (at < 0) at = source.norm.indexOf(want);
  if (at < 0) return null;
  return { start: source.map[at], end: source.map[at + want.length - 1] + 1, normEnd: at + want.length };
}

/** 每个〔图N〕标记在原文里的位置。 */
export function markerPositions(text) {
  return [...String(text).matchAll(MARK)].map((m) => ({ n: Number(m[1]), pos: m.index }));
}

/** 图片分给位置最近的那条话术（在话术范围内 = 距离 0；一样近时给前面那条）。spans：[{ start, end }]。返回每条话术的图片编号。 */
export function assignImages(markers, spans) {
  const out = spans.map(() => []);
  for (const { n, pos } of markers) {
    let best = -1;
    let bestDist = Infinity;
    spans.forEach((sp, i) => {
      if (!sp) return;
      const d = pos < sp.start ? sp.start - pos : pos >= sp.end ? pos - sp.end : 0;
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    if (best >= 0) out[best].push(n);
  }
  return out;
}

const toList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,，、;；]/)).map((x) => String(x).trim()).filter(Boolean);

/**
 * AI 的结果 → 导入预览的话术。
 * aiItems：AI 返回的数组（各份合在一起，按顺序）；fullText / images：blocksToAiText 的结果；stages：可以用的合作阶段。
 */
export function itemsFromAi(aiItems, { text: fullText, images }, { stages = [], customs = [] } = {}) {
  const source = normalizeWithMap(fullText);
  let cursor = 0;
  const items = [];
  const spans = [];
  for (const raw of aiItems || []) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? raw.名称 ?? '').trim();
    const body = String(raw.text ?? raw.正文 ?? '').replace(MARK, '').trim();
    if (!body) continue;
    const purposeText = String(raw.purpose ?? raw.用途 ?? '');
    const p = parsePurpose(purposeText, customs) || { purpose: PURPOSE.REMINDER };
    const stageList = toList(raw.stages ?? raw.适用阶段);
    const unknown = stageList.filter((s) => !stages.includes(s));
    const warnings = [];
    if (unknown.length) warnings.push(`不认识的阶段：${unknown.join('、')}（已去掉）`);
    if (!parsePurpose(purposeText, customs)) warnings.push(`不认识的用途：${purposeText || '空'}，先放进「阶段提醒」`);
    const found = locate(source, body, cursor);
    let finalText = body;
    if (found) {
      cursor = Math.max(cursor, found.normEnd);
      // 正文用原文里的那一段（去掉图片标记），保证一字不改
      finalText = fullText.slice(found.start, found.end).replace(MARK, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      warnings.push('正文在原文里找不到（AI 可能改了字），请核对后再导入');
    }
    const keywords = toList(raw.keywords ?? raw.关键词).join(', ');
    if (p.purpose === PURPOSE.AUTOREPLY && !keywords) warnings.push('自动回复没有关键词：只能靠 AI 识别意图命中');
    items.push({
      category: found ? `AI 整理 · ${purposeText || '其他'}` : 'AI 整理 · 需要核对（正文和原文对不上）',
      name: name || `AI 整理-${items.length + 1}`,
      text: finalText,
      note: String(raw.note ?? raw.备注 ?? '').trim(),
      stages: stageList.filter((s) => stages.includes(s)),
      unknownStages: [],
      purpose: p.purpose,
      round: p.round,
      keywords,
      brands: [],
      lang: '',
      intent: String(raw.intent ?? raw.意图描述 ?? '').trim(),
      images: [],
      warnings,
      skip: !found,
      aiMismatch: !found,
    });
    // 计算图片距离时按整行算（表格行右边的翻译、同一行的图片都算这条话术的）
    if (found) {
      const lineEnd = fullText.indexOf('\n', found.end);
      spans.push({ start: fullText.lastIndexOf('\n', found.start - 1) + 1, end: lineEnd < 0 ? fullText.length : lineEnd });
    } else spans.push(null);
  }
  const assigned = assignImages(markerPositions(fullText), spans);
  items.forEach((it, i) => {
    it.images = assigned[i].map((n) => images[n - 1]).filter(Boolean);
    if (it.images.length > 5) {
      it.warnings.push(`图片有 ${it.images.length} 张，只保留前 5 张`);
      it.images = it.images.slice(0, 5);
    }
  });
  return items;
}

/** 文档看起来不是标准格式：没有识别出话术，或大部分话术没有任何属性、或很多段落没归到话术下。 */
export function looksUnstructured({ items, ignored }) {
  if (!items.length) return true;
  const bare = items.filter((it) => !it.stages.length && !it.keywords && !it.intent && it.purpose === PURPOSE.REMINDER).length;
  // 开头的说明文字等少量段落没归到话术下是正常的；没归进去的段落多了才算
  return ignored > Math.max(2, items.length * 0.3) || bare / items.length > 0.6;
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./scripts/ai-import.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const results = [];
  const check = (name, cond) => results.push({ name, ok: Boolean(cond) });
  const blocks = [
    { type: 'p', text: '打招呼', bold: true, images: [] },
    { type: 'table', rows: [[{ text: 'Hi {客户名}, we’d love to send you a free wig!', images: [] }, { text: '你好，想免费寄假发给你', images: [] }]] },
    { type: 'img', images: ['data:image/png;base64,AAA'] },
    { type: 'p', text: '收到货\nThanks for receiving it.\n  Please film a try-on video.', images: ['data:image/png;base64,BBB'] },
  ];
  const doc = blocksToAiText(blocks);
  check('块转文字：表格行', doc.text.includes('| Hi {客户名}, we’d love to send you a free wig! | 你好，想免费寄假发给你 |'));
  check('块转文字：图片标记', doc.images.length === 2 && doc.text.includes('〔图1〕') && doc.text.includes('〔图2〕'));
  check('分段', chunkText('a\n\nbbbb\n\ncc', 6).length === 3 && chunkText('a\n\nb', 100).length === 1);
  const src = normalizeWithMap('A  b\n〔图1〕c');
  check('归一化去标记和空白', src.norm === 'A b c');
  const ai = [
    { name: '开场白', stages: ['已建联'], purpose: '开场白', keywords: [], intent: '', text: "Hi {客户名}, we'd love to send you a free wig!", note: '你好' },
    { name: '收到货', stages: ['已收货', '乱写'], purpose: '阶段提醒', keywords: [], intent: '', text: 'Thanks for receiving it. Please film a try-on video.', note: '' },
    { name: '编的', stages: [], purpose: '自动回复', keywords: ['price'], intent: '问价格', text: 'Our price is $10', note: '' },
  ];
  const items = itemsFromAi(ai, doc, { stages: ['已建联', '已收货'] });
  check('引号样式不同也能对上，正文取原文', items[0].text === 'Hi {客户名}, we’d love to send you a free wig!' && !items[0].aiMismatch);
  check('多行正文保留原文换行', items[1].text === 'Thanks for receiving it.\n  Please film a try-on video.'.replace(/[ \t]+\n/g, '\n') || items[1].text.startsWith('Thanks for receiving it.\n'));
  check('不认识的阶段去掉并提示', items[1].stages.join() === '已收货' && items[1].warnings.some((w) => w.includes('乱写')));
  check('编出来的正文标为需要核对并跳过', items[2].aiMismatch && items[2].skip && items[2].category.includes('需要核对'));
  check('图片分给最近的话术', items[0].images.length === 1 && items[0].images[0].endsWith('AAA') && items[1].images.length === 1 && items[1].images[0].endsWith('BBB'));
  check('用途识别', items[0].purpose === PURPOSE.OPENER && items[2].purpose === PURPOSE.AUTOREPLY && items[2].keywords === 'price');
  check('图片分配：范围内距离 0', assignImages([{ n: 1, pos: 5 }], [{ start: 0, end: 10 }, { start: 5, end: 6 }])[0].length === 1);
  check('图片分配：一样近给前面', assignImages([{ n: 1, pos: 10 }], [{ start: 0, end: 8 }, { start: 12, end: 20 }])[0].length === 1);
  check('非标准格式判断', looksUnstructured({ items: [], ignored: 0 }) && !looksUnstructured({ items: [{ stages: ['a'], keywords: '', intent: '', purpose: 'opener' }], ignored: 1 }) && looksUnstructured({ items: [{ stages: ['a'], keywords: '', intent: '', purpose: 'opener' }], ignored: 5 }));
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}`);
  console.log(failed.length ? `失败 ${failed.length} 项` : `全部通过（${results.length} 项）`);
  return failed.length === 0;
}
