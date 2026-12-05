// 收件地址：单独加密存储，数据表里只写「城市, 国家」。
// - 用 AES-GCM（256 位）加密，密钥由浏览器生成、设为不可导出，存在 IndexedDB（shared/idb.js 的 keys）；
//   密文按手机号存在 IndexedDB 的 addresses 里，不进数据表、不进飞书、不进导出的 CSV、不写日志。
// - 作用是让完整地址不出现在表格、导出文件和日志里；能使用这个浏览器和插件的人仍然可以查看。
// - 清除浏览器的扩展数据会同时清掉地址和密钥，无法恢复。
import { STORES, idbGet, idbPut, idbDelete } from './idb.js';

const KEY_NAME = 'address-key';

/** 地址的字段（顺序即表单顺序）。 */
export const ADDRESS_FIELDS = Object.freeze([
  ['name', '收件人'],
  ['phone', '收件电话'],
  ['line1', '地址第一行'],
  ['line2', '地址第二行'],
  ['city', '城市'],
  ['state', '州 / 省'],
  ['zip', '邮编'],
  ['country', '国家'],
]);

async function getKey() {
  const saved = await idbGet(STORES.KEYS, KEY_NAME);
  if (saved?.key) return saved.key;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await idbPut(STORES.KEYS, { name: KEY_NAME, key, createdAt: Date.now() });
  return key;
}

/** 数据表里显示的摘要：「城市, 国家」。 */
export function addressSummary(address) {
  return [address?.city, address?.country].map((s) => String(s ?? '').trim()).filter(Boolean).join(', ');
}

function cleanAddress(address) {
  const out = {};
  for (const [k] of ADDRESS_FIELDS) out[k] = String(address?.[k] ?? '').trim();
  return out;
}

/** 加密保存；返回摘要（写进数据表的「收件地址」列）。地址全空时删除。 */
export async function saveAddress(phone, address) {
  if (!phone) throw new Error('没有手机号，不能保存地址');
  const clean = cleanAddress(address);
  if (!Object.values(clean).some(Boolean)) {
    await idbDelete(STORES.ADDRESSES, phone);
    return '';
  }
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(clean)));
  await idbPut(STORES.ADDRESSES, { phone, iv, data: new Uint8Array(data), updatedAt: Date.now() });
  return addressSummary(clean);
}

/** 解密读取；没有保存过返回 null。 */
export async function getAddress(phone) {
  const row = await idbGet(STORES.ADDRESSES, phone);
  if (!row) return null;
  const key = await getKey();
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv }, key, row.data);
  return cleanAddress(JSON.parse(new TextDecoder().decode(plain)));
}

export async function deleteAddress(phone) {
  await idbDelete(STORES.ADDRESSES, phone);
}

/** 多行文本（复制给物流用）。 */
export function formatAddress(address) {
  const a = cleanAddress(address);
  return [a.name, a.phone, a.line1, a.line2, [a.city, a.state, a.zip].filter(Boolean).join(', '), a.country].filter(Boolean).join('\n');
}
