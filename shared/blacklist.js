// 黑名单：回复了拒绝类关键词（或手动加入）的号码，永不再联系。存在 chrome.storage.local 的 blacklist 键。
// 结构：{ 号码: { at: 加入时间, reason: 原因 } }。号码是清洗后的纯数字（含国家区号）。
import { KEYS, get, update } from './storage.js';

export async function getBlacklist() {
  return get(KEYS.BLACKLIST, {});
}

/** 号码集合（导入、发送前过滤用）。 */
export async function blacklistSet() {
  return new Set(Object.keys(await getBlacklist()));
}

export function addToBlacklist(phone, reason = '') {
  const key = String(phone || '').replace(/\D/g, '');
  if (!key) return Promise.resolve(false);
  return update(KEYS.BLACKLIST, {}, (list) => {
    if (list[key]) return { value: list, result: false };
    return { value: { ...list, [key]: { at: Date.now(), reason: String(reason).slice(0, 100) } }, result: true };
  });
}

/** 用设置页编辑后的号码列表覆盖黑名单（保留已有号码的加入时间和原因）。 */
export function setBlacklistPhones(phones) {
  return update(KEYS.BLACKLIST, {}, (list) => {
    const next = {};
    for (const p of phones) {
      const key = String(p || '').replace(/\D/g, '');
      if (key) next[key] = list[key] || { at: Date.now(), reason: '手动添加' };
    }
    return { value: next, result: Object.keys(next).length };
  });
}
