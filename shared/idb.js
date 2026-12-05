// IndexedDB 小封装：话术和品牌的图片（images）、加密收件地址（addresses）、密钥（keys）。
// 扩展的所有页面和 service worker 共用同一个数据库（同一个扩展来源）。
// 图片等二进制数据放这里，不放 chrome.storage.local（那里只适合放 JSON）。

const DB_NAME = 'wa-outreach';
const DB_VERSION = 1;
export const STORES = Object.freeze({ IMAGES: 'images', ADDRESSES: 'addresses', KEYS: 'keys' });

let opening = null;

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 操作失败'));
  });
}

export function openDb() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORES.IMAGES)) db.createObjectStore(STORES.IMAGES, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORES.ADDRESSES)) db.createObjectStore(STORES.ADDRESSES, { keyPath: 'phone' });
      if (!db.objectStoreNames.contains(STORES.KEYS)) db.createObjectStore(STORES.KEYS, { keyPath: 'name' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      opening = null;
      reject(req.error || new Error('打开本地数据库失败'));
    };
    req.onblocked = () => reject(new Error('本地数据库被其他页面占用，请关闭插件的其他页面后重试'));
  });
  return opening;
}

/** 在一个事务里执行 fn(store)，返回 fn 的结果（等事务完成）。 */
export async function withStore(name, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    let result;
    Promise.resolve(fn(tx.objectStore(name)))
      .then((r) => {
        result = r;
      })
      .catch((err) => {
        try {
          tx.abort();
        } catch {
          /* 事务已结束 */
        }
        reject(err);
      });
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务被中止'));
  });
}

export const idbGet = (store, key) => withStore(store, 'readonly', (s) => request(s.get(key)));
export const idbPut = (store, value) => withStore(store, 'readwrite', (s) => request(s.put(value)));
export const idbDelete = (store, key) => withStore(store, 'readwrite', (s) => request(s.delete(key)));
export const idbKeys = (store) => withStore(store, 'readonly', (s) => request(s.getAllKeys()));
