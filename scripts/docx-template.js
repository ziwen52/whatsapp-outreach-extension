// 生成「话术模板.docx」：按推荐格式写好示例（二级标题 + 属性行 + 正文 + 图片），另附兼容格式（加粗分类 + 两列表格）的示例。
// 用 shared/zip.js 打包最小的 WordprocessingML，Word、WPS、飞书都能打开；导入时由 mammoth 识别标题样式。
import { zipFiles } from '../shared/zip.js';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const run = (text, { bold = false } = {}) => `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
const para = (text, { style = '', bold = false } = {}) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${text ? run(text, { bold }) : ''}</w:p>`;

/** 内嵌图片（rId 指向 word/media 里的文件），尺寸单位 EMU。 */
function imagePara(rId, id, widthPx, heightPx) {
  const cx = widthPx * 9525;
  const cy = heightPx * 9525;
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="示例图片 ${id}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="image${id}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
}

function table(rows) {
  const cell = (content) => `<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>${content}</w:tc>`;
  const border = '<w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders>';
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/>${border}</w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>${rows
    .map((r) => `<w:tr>${r.map((c) => cell(c)).join('')}</w:tr>`)
    .join('')}</w:tbl>`;
}

/** 一张示例图片（PNG）：浅色底 + 文字。 */
async function sampleImage(label, color) {
  const canvas = new OffscreenCanvas(360, 200);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 360, 200);
  ctx.fillStyle = '#1f2328';
  ctx.font = 'bold 26px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 180, 100);
  return canvas.convertToBlob({ type: 'image/png' });
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="80"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="40"/></w:rPr></w:style>
</w:styles>`;

/** 生成模板 .docx（Blob）。 */
export async function buildTemplateDocx() {
  const img1 = await sampleImage('视频要求示意图', '#e1f3f0');
  const img2 = await sampleImage('试戴效果示例', '#fdf1dc');
  const body = [
    para('话术导入模板', { style: 'Title' }),
    para('用法：每个「二级标题」是一条话术。标题下面以「阶段：」「用途：」「关键词：」「品牌：」开头的行是属性（中英文冒号都可以），可选的还有「语言：」「意图：」「备注：」；其余文字是正文；正文里的图片按顺序归到这条话术（每条最多 5 张）。'),
    para('阶段可以写：已建联、有意向、已确认、待寄样、已寄样、已收货、视频已发布、已完成、不感兴趣、不符合要求（多个用逗号分隔，不写表示全部阶段）。用途可以写：开场白、第 2 轮跟进、第 3 轮跟进、自动回复、阶段提醒。品牌不写表示所有品牌。'),
    para('正文里可以用变量：{客户名}、{TK 账号}、{品牌名}、{品牌账号}、{品牌标签}、{视频要求}，发送时按达人的数据替换。'),
    para('开场白 - 寄样邀请', { style: 'Heading2' }),
    para('阶段：已建联'),
    para('用途：开场白'),
    para('品牌：THE FOX'),
    para('语言：英文'),
    para('Hi {客户名}! We love your content. We are {品牌名} ({品牌账号}) and would like to send you a free wig to try. Interested?'),
    para('第 2 轮跟进 - 再次邀请', { style: 'Heading2' }),
    para('用途：第 2 轮跟进'),
    para('Hi {客户名}, just checking in — our free wig offer is still open for you 😊'),
    para('自动回复 - 视频要求', { style: 'Heading2' }),
    para('用途：自动回复'),
    para('关键词：video, requirement, 要求'),
    para('意图：达人问视频要怎么拍'),
    para('Here are our video requirements: {视频要求}. Please tag {品牌账号} and use {品牌标签}. Example:'),
    imagePara('rIdImg1', 1, 360, 200),
    para('阶段提醒 - 寄样前确认地址', { style: 'Heading2' }),
    para('阶段：已确认, 待寄样'),
    para('用途：阶段提醒'),
    para('Could you send me your full shipping address and phone number? We will ship within 2 days.'),
    para(''),
    para('兼容格式示例（我们现有的话术文档）', { style: 'Heading1' }),
    para('下面这种「加粗分类 + 两列表格」也能导入：每一行是一条话术，左列是发送内容，右列是备注（中文翻译），分类名作为话术名前缀。单元格里的图片归到这一行。'),
    para('开场白', { bold: true }),
    table([
      [para('Hi! We are a wig brand and would love to collab with you.'), para('你好！我们是假发品牌，想和你合作。')],
      [para('Would you like a free wig in exchange for a try-on video?') + imagePara('rIdImg2', 2, 240, 133), para('想要一顶免费假发吗？只需要拍一个试戴视频。')],
    ]),
  ].join('');
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return zipFiles(
    [
      {
        name: '[Content_Types].xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
      },
      {
        name: '_rels/.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      },
      { name: 'word/document.xml', data: document },
      { name: 'word/styles.xml', data: STYLES },
      {
        name: 'word/_rels/document.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/></Relationships>`,
      },
      { name: 'word/media/image1.png', data: img1, store: true },
      { name: 'word/media/image2.png', data: img2, store: true },
    ],
    { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  );
}
