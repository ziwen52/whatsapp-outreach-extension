// 话术和品牌的图片：存在 IndexedDB（shared/idb.js 的 images），话术和品牌里只存图片 id。
// 单张超过 1MB 时自动压缩成 JPG，长边不超过 1600 像素（压缩后仍超过 1MB 就再降低质量）。
import { STORES, idbGet, idbPut, idbDelete, idbKeys } from './idb.js';

export const MAX_IMAGE_BYTES = 1024 * 1024;
export const MAX_EDGE = 1600;
export const IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export function newImageId() {
  return `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 超过 1MB 的图片压成 JPG（长边 ≤ 1600）；没超过的原样返回。 */
export async function compressIfNeeded(blob) {
  if (blob.size <= MAX_IMAGE_BYTES) return blob;
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // 透明背景转 JPG 时填白色
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  let out = null;
  for (const quality of [0.85, 0.72, 0.6, 0.45]) {
    out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    if (out.size <= MAX_IMAGE_BYTES) break;
  }
  return out;
}

/** 保存一张图片（必要时压缩），返回 { id, type, size, compressed }。 */
export async function saveImage(blob, { name = '', id = newImageId() } = {}) {
  const type = String(blob.type || '').toLowerCase();
  if (!type.startsWith('image/')) throw new Error(`不是图片文件：${name || type || '未知类型'}`);
  const stored = await compressIfNeeded(blob);
  await idbPut(STORES.IMAGES, { id, blob: stored, type: stored.type || type, size: stored.size, name, createdAt: Date.now() });
  return { id, type: stored.type || type, size: stored.size, compressed: stored !== blob };
}

/** 读取图片：{ id, blob, type, size, name }；不存在返回 null。 */
export async function getImage(id) {
  return (await idbGet(STORES.IMAGES, id)) || null;
}

export async function deleteImage(id) {
  await idbDelete(STORES.IMAGES, id);
}

export async function allImageIds() {
  return idbKeys(STORES.IMAGES);
}

/** 删除没有被引用的图片（话术、品牌都不再用到的）。返回删除的张数。 */
export async function deleteUnusedImages(usedIds) {
  const used = new Set(usedIds);
  let n = 0;
  for (const id of await allImageIds()) {
    if (!used.has(id)) {
      await deleteImage(id);
      n += 1;
    }
  }
  return n;
}

/** 扩展名（导出 zip 用）。 */
export function extOf(type) {
  return { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }[type] || 'bin';
}

export function typeOfExt(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  return { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }[ext] || '';
}
