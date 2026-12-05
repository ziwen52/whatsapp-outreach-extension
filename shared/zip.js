// 简单的 .zip 读写（话术库导出 / 导入、生成 .docx 模板）。不依赖第三方库：
// 压缩和解压用浏览器自带的 CompressionStream / DecompressionStream（deflate-raw）。
// 支持「不压缩」和「deflate」两种方式，文件名用 UTF-8；不支持 ZIP64 和加密（话术库用不到）。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  throw new Error('不支持的文件内容类型');
}

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** 本地时间 → DOS 日期时间。 */
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * 打包：entries = [{ name, data, store? }]，data 可以是字符串、Uint8Array、Blob。
 * store: true 时不压缩（图片本身已压缩）。返回 Blob。
 */
export async function zipFiles(entries, { mimeType = 'application/zip' } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  const { time, date } = dosTime(new Date());
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const raw = await toBytes(entry.data);
    const method = entry.store ? 0 : 8;
    const body = method === 8 ? await pipe(raw, new CompressionStream('deflate-raw')) : raw;
    const crc = crc32(raw);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 文件名
    local.setUint16(8, method, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), name, body);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, method, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, crc, true);
    cd.setUint32(20, body.length, true);
    cd.setUint32(24, raw.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: mimeType });
}

/** 解包：返回 Map（文件名 → Uint8Array）。目录条目忽略。 */
export async function unzip(input) {
  const bytes = await toBytes(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 .zip 文件');
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const files = new Map();
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error('.zip 文件已损坏（目录）');
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('.zip 文件已损坏（文件头）');
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const body = bytes.subarray(start, start + compSize);
    let data;
    if (method === 0) data = body.slice();
    else if (method === 8) data = await pipe(body, new DecompressionStream('deflate-raw'));
    else throw new Error(`不支持的压缩方式（${method}）：${name}`);
    if (crc32(data) !== crc) throw new Error(`.zip 文件已损坏（校验失败）：${name}`);
    files.set(name, data);
  }
  return files;
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/zip.js').then(m => m.runSelfTests())"
export async function runSelfTests() {
  const failures = [];
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  check('CRC32', crc32(new TextEncoder().encode('123456789')).toString(16), 'cbf43926');
  const img = new Uint8Array(3000).map((_, i) => (i * 7) % 256);
  const blob = await zipFiles([
    { name: 'library.json', data: JSON.stringify({ a: '你好'.repeat(100) }) },
    { name: 'images/图片 1.png', data: img, store: true },
    { name: 'empty.txt', data: '' },
  ]);
  const files = await unzip(blob);
  check('文件列表', [...files.keys()], ['library.json', 'images/图片 1.png', 'empty.txt']);
  check('文字内容（压缩）', JSON.parse(new TextDecoder().decode(files.get('library.json'))).a.length, 200);
  check('二进制内容（不压缩）', Array.from(files.get('images/图片 1.png').slice(0, 5)), [0, 7, 14, 21, 28]);
  let bad = '';
  try {
    await unzip(new TextEncoder().encode('not a zip'));
  } catch (err) {
    bad = err.message;
  }
  check('不是 zip', bad, '不是有效的 .zip 文件');
  const total = 5;
  console.log(`zip.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
