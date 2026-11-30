// CSV 解析与生成（RFC 4180）：支持双引号包裹、"" 转义、字段内的逗号和换行、CRLF/LF、开头的 BOM。

/** 把 CSV 文本解析成二维数组。 */
export function parseCSV(text, delimiter = ',') {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += c;
        i += 1;
      }
      continue;
    }
    if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\r' || c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (c === '\r' && text[i + 1] === '\n') i += 1;
    } else {
      field += c;
    }
    i += 1;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function escapeField(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 把二维数组生成 CSV 文本（CRLF 换行，不含 BOM；需要 BOM 时由调用方在前面加 '﻿'）。 */
export function toCSV(rows) {
  return rows.map((row) => row.map(escapeField).join(',')).join('\r\n') + '\r\n';
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/csv.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  check('简单', parseCSV('a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
  check('BOM 与 LF', parseCSV('﻿手机号,客户名\n123,张三'), [['手机号', '客户名'], ['123', '张三']]);
  check('引号、逗号、换行', parseCSV('"a,1","他说""你好""","第一行\r\n第二行"\n'), [
    ['a,1', '他说"你好"', '第一行\r\n第二行'],
  ]);
  check('空字段', parseCSV('a,,c\n,,\n'), [['a', '', 'c'], ['', '', '']]);
  const table = [
    ['手机号', '备注'],
    ['8613800138000', '含,逗号'],
    ['442079460958', '含"引号"和\n换行'],
    ['1', ''],
  ];
  check('往返', parseCSV(toCSV(table)), table);
  const total = 5;
  console.log(`csv.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
