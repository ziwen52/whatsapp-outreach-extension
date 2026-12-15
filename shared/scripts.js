// 话术库（v0.10.0 起替代设置里的开场白、跟进话术和自动回复规则）和品牌配置。
//
// 话术库存在 chrome.storage.local 的 script_library 键：{ version: 1, seq, items: [话术] }
// 话术：{
//   id（T1、T2……，只增不减，删除后不复用；从旧版自动回复规则迁移来的保留原来的 r_ 开头 ID）,
//   name 名称, purpose 用途（opener 开场白 / followup 跟进 / reference 参考素材：插件不会发送，留给以后 AI 生成回复时参考）,
//   round 第几轮（跟进 2~5）, stages 适用的合作阶段（空 = 全部）, brands 适用品牌（空 = 全部）, lang 语言,
//   text 文字（支持变量）, note 备注, images 图片 id（0~5 张，图片在 IndexedDB）, enabled 启用
// }
// v0.14.0 删除了自动回复、阶段提醒、停留提醒、回复后跟进和自定义用途：这些话术读取时一律变成「参考素材」（保留编号和图片），
// 关键词、意图描述字段去掉。
// 品牌在设置 brands：[{ id, name, account, tags, videoReq, images（0~3 张）, link }]。
// 话术里的 {品牌名} {品牌账号} {品牌标签} {视频要求} {品牌链接} {合作标注} 按这位达人的「合作品牌」替换；
// 用到了品牌变量却找不到品牌配置时不发送（返回 error），避免发出缺字的消息。
//
// 图片（v0.18.1）：开场白、跟进只要有文字或图片之一就能用；先发文字再按顺序发图片，只有图片时只发图片。
// 图片只有 wa-js 驱动能发：DOM 驱动不选只有图片的话术，有文字的只发文字；人工确认模式不选只有图片的（没有可以按回车的内容）。
// 「已发内容」列：只有图片时写「[图片×N]」，文字 + 图片时写「文字 [图片×N]」（sentLabel）；这个标记不拿去和聊天记录对照。
import { KEYS, get, update } from './storage.js';
import { renderTemplate, templateLibrary, enabledItems, splitTemplates } from './template.js';
import { COOP } from '../datasource/schema.js';

export const PURPOSE = Object.freeze({ OPENER: 'opener', FOLLOWUP: 'followup', REFERENCE: 'reference' });
export const PURPOSE_LABEL = Object.freeze({ opener: '开场白', followup: '跟进', reference: '参考素材' });

/** 用途在下拉框里的值：followup:2 等，其余就是 purpose。 */
export const purposeKey = (s) => (s.purpose === PURPOSE.FOLLOWUP ? `followup:${s.round || 2}` : s.purpose);
export function fromPurposeKey(key) {
  const [purpose, round] = String(key ?? '').split(':');
  if (purpose === PURPOSE.FOLLOWUP) return { purpose, round: Number(round) || 2 };
  return { purpose: Object.values(PURPOSE).includes(purpose) ? purpose : PURPOSE.REFERENCE, round: undefined };
}

/** 用途的所有选项 [[值, 显示名]]。 */
export function purposeOptions() {
  return [['opener', '开场白'], ...[2, 3, 4, 5].map((n) => [`followup:${n}`, `第 ${n} 轮跟进`]), ['reference', '参考素材']];
}
export const MAX_SCRIPT_IMAGES = 5;
export const MAX_BRAND_IMAGES = 3;
/** 话术「适用阶段」可选的合作阶段。 */
export const coopStageList = () => COOP.all;
export const BRAND_VARS = Object.freeze(['品牌名', '品牌账号', '品牌标签', '视频要求', '品牌链接', '合作标注', '报名链接']);
/** 合作标注的默认值：达人发合作视频时需要标明是合作（例如 TikTok 的「品牌合作内容」开关 + #ad）。 */
export const DEFAULT_DISCLOSURE = '#ad #gifted';

/** 用途的显示名：「第 2 轮跟进」等。 */
export function purposeName(script) {
  const p = script?.purpose;
  if (p === PURPOSE.FOLLOWUP) return `第 ${script.round || 2} 轮跟进`;
  return PURPOSE_LABEL[p] || '未设置';
}

const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,，、]/)).map((s) => String(s).trim()).filter(Boolean);

/** 整理一条话术（补默认值、去掉多余字段）。旧版删掉的用途（自动回复、阶段提醒等）一律变成参考素材。 */
export function normalizeScript(s) {
  const purpose = Object.values(PURPOSE).includes(s?.purpose) ? s.purpose : PURPOSE.REFERENCE;
  const round = purpose === PURPOSE.FOLLOWUP ? Math.min(5, Math.max(2, Number(s?.round) || 2)) : undefined;
  return {
    id: String(s?.id || ''),
    name: String(s?.name ?? '').trim(),
    purpose,
    ...(round ? { round } : {}),
    stages: [...new Set(list(s?.stages))],
    brands: [...new Set(list(s?.brands))],
    lang: String(s?.lang ?? '').trim(),
    text: String(s?.text ?? '').trim(),
    note: String(s?.note ?? '').trim(),
    images: (Array.isArray(s?.images) ? s.images : []).filter(Boolean).slice(0, MAX_SCRIPT_IMAGES),
    enabled: s?.enabled !== false,
  };
}

/** 新的话术 ID：T + 序号（只增不减）。会修改 lib.seq。 */
export function nextScriptId(lib) {
  const id = `T${lib.seq}`;
  lib.seq += 1;
  return id;
}

/** 编号里最大的数字 + 1（保证不和已有的重复）。 */
function seqAfter(items, seq = 1) {
  const max = Math.max(0, ...items.map((it) => Number(String(it.id).replace(/^T/, '')) || 0));
  return Math.max(Number(seq) || 1, max + 1);
}

/**
 * 旧版本的数据迁移成话术库（结果是确定的，迁移前后 ID 一致）：
 * 开场白 → 开场白；第 2~5 轮跟进话术 → 第 N 轮跟进；自动回复规则 → 参考素材（保留原 ID，关键词写进备注）。
 * 停用的照样迁移（enabled: false）。
 */
export function migrateFromSettings(settings = {}) {
  const old = templateLibrary(settings);
  const items = [];
  for (const it of old.openers) items.push(normalizeScript({ id: it.id, name: `开场白 ${it.id}`, purpose: PURPOSE.OPENER, text: it.text, enabled: !it.disabled }));
  old.groups.forEach((group, i) => {
    for (const it of group) {
      items.push(normalizeScript({ id: it.id, name: `第 ${i + 2} 轮跟进 ${it.id}`, purpose: PURPOSE.FOLLOWUP, round: i + 2, text: it.text, enabled: !it.disabled }));
    }
  });
  for (const rule of settings.replyRules || []) {
    if (!String(rule?.reply ?? '').trim()) continue;
    items.push(
      normalizeScript({
        id: rule.id,
        name: `自动回复：${String(rule.keywords || '').slice(0, 20)}`,
        purpose: PURPOSE.REFERENCE,
        note: rule.keywords ? `原自动回复关键词：${rule.keywords}` : '',
        text: rule.reply,
        enabled: rule.enabled !== false,
      }),
    );
  }
  // 侧边栏选定的打招呼语：旧版存的是「启用的开场白」里的序号，换成话术 ID
  const index = Number(settings.greetingIndex);
  const greetingId = Number.isInteger(index) && index >= 0 ? enabledItems(old.openers)[index]?.id || '' : '';
  return { library: { version: 1, seq: seqAfter(items, old.seq), items }, greetingId };
}

function normalizeLibrary(lib) {
  const items = (lib?.items || []).map(normalizeScript).filter((s) => s.id);
  return { version: 1, seq: seqAfter(items, lib?.seq), items };
}

/** 读取话术库；还没有时从旧设置迁移（只读，不写入；写入由后台启动时的 ensureScriptLibrary 完成）。 */
export async function getLibrary(settings) {
  const saved = await get(KEYS.SCRIPTS, null);
  if (saved) return normalizeLibrary(saved);
  const s = settings || (await import('./storage.js').then((m) => m.getSettings()));
  return migrateFromSettings(s).library;
}

/**
 * 第一次运行时把旧数据迁移成话术库并保存；同时把设置里的 greetingIndex 换成 greetingId。
 * 已经有话术库时什么都不做。返回是否迁移了。
 */
export async function ensureScriptLibrary(getSettingsFn, saveSettingsFn) {
  if (await get(KEYS.SCRIPTS, null)) return false;
  const settings = await getSettingsFn();
  const { library, greetingId } = migrateFromSettings(settings);
  const done = await update(KEYS.SCRIPTS, null, (cur) => (cur ? { value: cur, result: false } : { value: library, result: true }));
  if (done) await saveSettingsFn({ greetingId });
  return done;
}

/** 读-改-写话术库：fn(lib) 修改 lib（可以返回结果）。 */
export function updateLibrary(fn) {
  return update(KEYS.SCRIPTS, null, async (cur) => {
    // 还没保存过话术库（后台还没来得及迁移）：从旧设置迁移出来再改，不会丢掉旧话术
    const base = cur || migrateFromSettings(await (await import('./storage.js')).getSettings()).library;
    const lib = normalizeLibrary(base);
    const result = await fn(lib);
    return { value: normalizeLibrary(lib), result };
  });
}

// ---------- 品牌 ----------

export function normalizeBrand(b) {
  return {
    id: String(b?.id || `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
    name: String(b?.name ?? '').trim(),
    account: String(b?.account ?? '').trim(),
    tags: String(b?.tags ?? '').trim(),
    videoReq: String(b?.videoReq ?? '').trim(),
    images: (Array.isArray(b?.images) ? b.images : []).filter(Boolean).slice(0, MAX_BRAND_IMAGES),
    link: String(b?.link ?? '').trim(),
    signupLink: String(b?.signupLink ?? '').trim(), // 报名链接（v0.16.0，占位符 {报名链接}）
    disclosure: b?.disclosure === undefined ? DEFAULT_DISCLOSURE : String(b.disclosure).trim(),
  };
}

const keyOf = (s) => String(s ?? '').trim().toLowerCase();

/** 这条记录的品牌配置（按「合作品牌」列的名称匹配，不区分大小写）；没有返回 null。 */
export function brandOf(record, settings) {
  const name = keyOf(record?.合作品牌);
  if (!name) return null;
  return (settings?.brands || []).map(normalizeBrand).find((b) => keyOf(b.name) === name) || null;
}

/** 话术用到了品牌变量吗。 */
export function usesBrandVars(text) {
  return BRAND_VARS.some((v) => String(text ?? '').includes(`{${v}}`));
}

/**
 * 替换变量：数据表的列（{客户名} 等）+ 品牌变量。返回 { text } 或 { error }。
 * 用到了品牌变量，但这条记录没填合作品牌 / 品牌没有配置 → error（不发送）。
 */
export function renderScript(script, record, settings = {}) {
  const raw = String(script?.text ?? '');
  const brand = brandOf(record, settings);
  if (usesBrandVars(raw) && !brand) {
    const name = String(record?.合作品牌 ?? '').trim();
    return { error: name ? `找不到品牌「${name}」的配置（话术 ${script.id} 用了品牌变量），请在设置页「品牌」里添加` : `这位达人没有填「合作品牌」，话术 ${script.id} 用了品牌变量，不能发送` };
  }
  const values = { 品牌名: brand?.name, 品牌账号: brand?.account, 品牌标签: brand?.tags, 视频要求: brand?.videoReq, 品牌链接: brand?.link, 合作标注: brand?.disclosure, 报名链接: brand?.signupLink };
  const withBrand = raw.replace(/\{(品牌名|品牌账号|品牌标签|视频要求|品牌链接|合作标注|报名链接)\}/g, (_, k) => values[k] || '');
  return { text: renderTemplate(withBrand, record, { defaultName: settings.defaultName || '' }).trim() };
}

// ---------- 选话术 ----------

/** 这条话术适用于这条记录吗（品牌、合作阶段）。 */
export function appliesTo(script, record) {
  if (script.brands.length) {
    const brand = keyOf(record?.合作品牌);
    if (!brand || !script.brands.some((b) => keyOf(b) === brand)) return false;
  }
  const stage = String(record?.合作阶段 ?? '').trim();
  if (script.stages.length && stage && !script.stages.includes(stage)) return false;
  return true;
}

/** 启用的、适用于这条记录的某种用途的话术（跟进再按轮次）。 */
export function scriptsFor(lib, purpose, record, { round } = {}) {
  return lib.items.filter(
    (s) => s.enabled && hasContent(s) && s.purpose === purpose && (purpose !== PURPOSE.FOLLOWUP || !round || s.round === round) && appliesTo(s, record),
  );
}

/** 话术有可以发的内容：文字或图片至少一样。 */
export function hasContent(s) {
  return Boolean(String(s?.text ?? '').trim()) || (Array.isArray(s?.images) && s.images.length > 0);
}

/** 只有图片、没有文字。 */
export function isImageOnly(s) {
  return !String(s?.text ?? '').trim() && Array.isArray(s?.images) && s.images.length > 0;
}

/** 去掉「[图片×N]」标记，剩下的文字才拿去和聊天记录对照；只有图片时为空。 */
export function stripImageLabel(text) {
  return String(text ?? '').replace(/\s*\[图片×\d+\]\s*$/, '').trim();
}

/** 「已发内容」列和预览：文字 + 「[图片×N]」。 */
export function sentLabel(text, imageCount = 0) {
  const t = String(text ?? '').trim();
  const n = Number(imageCount) || 0;
  return [t, n ? `[图片×${n}]` : ''].filter(Boolean).join(' ');
}

/**
 * 发送方式能发什么（v0.18.1）：images 能发图片（wa-js 驱动）；imageOnly 能发只有图片的（wa-js 且不是人工确认模式）。
 * 不能发图片时只选有文字的话术，发出时去掉图片。
 */
export function sendCaps({ sendDriver, sendMode } = {}) {
  const images = sendDriver === 'wajs';
  return { images, imageOnly: images && sendMode !== 'manual' };
}

function usable(s, caps) {
  if (!hasContent(s)) return false;
  return caps.imageOnly || !isImageOnly(s);
}

/** 替换变量后的结果带上图片（发不了图片时为空）。 */
function withImages(script, rendered, caps) {
  return { ...rendered, images: caps.images && !rendered.error ? [...(script.images || [])] : [] };
}

/**
 * 选开场白：记录自带「话术模板」列时用它（ID 记为「记录自带」）；
 * 否则在适用的开场白里选：侧边栏选定了某条（greetingId）且适用就用它，否则随机。
 * 返回 { text, id } 或 { error }（没有可用的开场白 / 品牌没配置）。
 */
export function chooseOpener(record, settings, lib, random = Math.random, caps = { images: true, imageOnly: true }) {
  const own = String(record?.话术模板 ?? '').trim();
  if (own) {
    // 数据表「话术模板」列只能写文字（要带图片的开场白在「话术管理」里建）
    const parts = splitTemplates(own);
    const picked = parts[Math.min(parts.length - 1, Math.floor(random() * parts.length))];
    return { ...renderScript({ id: '记录自带', text: picked }, record, settings), id: '记录自带', images: [] };
  }
  const all = scriptsFor(lib, PURPOSE.OPENER, record);
  const pool = all.filter((s) => usable(s, caps));
  if (!pool.length) {
    const why = all.length ? `适用的开场白都只有图片：只有图片的话术需要 wa-js 驱动，并且不能用「人工确认」发送模式` : '没有可用的开场白：请在「话术管理」里添加（注意适用品牌和阶段），或在数据表的「话术模板」列填写';
    return { error: why, noScripts: true };
  }
  const fixed = pool.find((s) => s.id === settings?.greetingId);
  const script = fixed || pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
  return { ...withImages(script, renderScript(script, record, settings), caps), id: script.id };
}

/** 跟进候选（给 shared/followup.js 的 chooseFollowUp）：适用于这位客户的、启用的跟进话术，已替换变量。 */
export function followUpCandidates(lib, record, settings, caps = { images: true, imageOnly: true }) {
  return scriptsFor(lib, PURPOSE.FOLLOWUP, record)
    .filter((s) => usable(s, caps))
    .map((s) => ({ id: s.id, round: s.round, ...withImages(s, renderScript(s, record, settings), caps) }));
}

/** 这条记录所有可能发过的开场白（断点续发时核对聊天记录用；包括停用的）。 */
export function allOpenerTexts(record, settings, lib) {
  const own = String(record?.话术模板 ?? '').trim();
  const scripts = own ? [{ id: '记录自带', text: own }] : lib.items.filter((s) => s.purpose === PURPOSE.OPENER && appliesTo(s, record));
  return scripts.map((s) => renderScript(s, record, settings).text).filter(Boolean);
}

/** 发出的文字是哪条话术（报表、统计用）；对不上返回空。 */
export function findScriptId(lib, record, sentText, settings) {
  const same = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim() === String(b ?? '').replace(/\s+/g, ' ').trim();
  if (!String(sentText ?? '').trim()) return '';
  const own = String(record?.话术模板 ?? '').trim();
  if (own && splitTemplates(own).some((t) => same(renderScript({ id: '', text: t }, record, settings).text, sentText))) return '记录自带';
  return lib.items.find((s) => same(renderScript(s, record, settings).text, sentText))?.id || '';
}

/** 话术和品牌用到的所有图片 id（清理没用的图片时用）。 */
export function usedImageIds(lib, settings) {
  return [...lib.items.flatMap((s) => s.images), ...(settings?.brands || []).flatMap((b) => b.images || [])];
}

// ---- 自测 ----
// 运行方式（在项目根目录）：
//   node -e "import('./shared/scripts.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push({ name, want, got });
  };
  const old = {
    templates: 'Hi {客户名}',
    openers: [{ id: 'T1', text: 'Hi {客户名}' }, { id: 'T2', text: 'Hey', disabled: true }, { id: 'T3', text: 'Yo {品牌名}' }],
    followUpGroups: [[{ id: 'T4', text: 'R2' }], [{ id: 'T5', text: 'R3' }], [], []],
    templateSeq: 7,
    greetingIndex: 1, // 启用的第 2 条 → T3
    replyRules: [{ id: 'r_abc', keywords: '价格, price', reply: '$10', enabled: true }],
  };
  const { library: lib, greetingId } = migrateFromSettings(old);
  check('迁移：保留原 ID', lib.items.map((s) => `${s.id}:${purposeName(s)}:${s.enabled}`), ['T1:开场白:true', 'T2:开场白:false', 'T3:开场白:true', 'T4:第 2 轮跟进:true', 'T5:第 3 轮跟进:true', 'r_abc:参考素材:true']);
  check('迁移：序号和选定的打招呼语', [lib.seq, greetingId], [7, 'T3']);
  const settings = { greetingId: '', brands: [{ id: 'b1', name: 'THE FOX', account: '@thefoxhair', tags: '#thefoxhair #wiginstall', videoReq: '开箱 + 试戴', link: '' }] };
  const amy = { 客户名: 'Amy', 合作品牌: 'the fox', 合作阶段: '' };
  check('品牌变量（品牌名不区分大小写）', renderScript({ id: 'x', text: '{客户名}，{品牌名} {品牌账号} {品牌标签}：{视频要求} {合作标注}' }, amy, settings).text, 'Amy，THE FOX @thefoxhair #thefoxhair #wiginstall：开箱 + 试戴 #ad #gifted');
  check('没填合作品牌 → 不发', Boolean(renderScript({ id: 'x', text: '{品牌名}' }, { 客户名: 'B' }, settings).error), true);
  check('没用品牌变量就不需要品牌', renderScript({ id: 'x', text: 'Hi {客户名}' }, { 客户名: 'B' }, settings).text, 'Hi B');
  // 适用品牌 / 阶段
  lib.items.push(normalizeScript({ id: 'T9', name: 'fox only', purpose: 'opener', text: 'fox', brands: ['THE FOX'] }));
  lib.items.push(normalizeScript({ id: 'T10', name: 'later', purpose: 'opener', text: 'later', stages: ['已确认'] }));
  check('适用品牌和阶段', scriptsFor(lib, 'opener', { 合作品牌: 'REBITA', 合作阶段: '有意向' }).map((s) => s.id), ['T1', 'T3']);
  check('品牌匹配时包含品牌专用话术', scriptsFor(lib, 'opener', amy).map((s) => s.id), ['T1', 'T3', 'T9', 'T10']);
  check('选定的打招呼语', chooseOpener(amy, { ...settings, greetingId: 'T9' }, lib).text, 'fox');
  check('记录自带模板优先', chooseOpener({ ...amy, 话术模板: '专属 {客户名}' }, settings, lib), { text: '专属 Amy', id: '记录自带', images: [] });
  // v0.18.1：图片或文字至少一样
  const imgLib = { items: [normalizeScript({ id: 'P1', purpose: 'opener', text: '', images: ['i1', 'i2'] }), normalizeScript({ id: 'P2', purpose: 'opener', text: 'Hi {客户名}', images: ['i3'] }), normalizeScript({ id: 'P3', purpose: 'opener', text: '', images: [] })] };
  const wajs = sendCaps({ sendDriver: 'wajs', sendMode: 'auto' });
  check('只有图片的话术可以选（wa-js 自动）；空话术不选', [chooseOpener(amy, settings, imgLib, () => 0, wajs), scriptsFor(imgLib, 'opener', amy).map((x) => x.id)], [{ text: '', images: ['i1', 'i2'], id: 'P1' }, ['P1', 'P2']]);
  check('DOM 驱动：不选只有图片的，有文字的去掉图片', chooseOpener(amy, settings, imgLib, () => 0, sendCaps({ sendDriver: 'dom', sendMode: 'auto' })), { text: 'Hi Amy', images: [], id: 'P2' });
  check('人工确认模式：不选只有图片的，文字 + 图片照常', chooseOpener(amy, settings, imgLib, () => 0, sendCaps({ sendDriver: 'wajs', sendMode: 'manual' })), { text: 'Hi Amy', images: ['i3'], id: 'P2' });
  check('全是只有图片的、又发不了：说明原因', Boolean(chooseOpener(amy, settings, { items: [imgLib.items[0]] }, () => 0, sendCaps({ sendDriver: 'dom' })).error?.includes('wa-js')), true);
  check('已发内容的写法', [sentLabel('', 2), sentLabel('Hi', 1), sentLabel('Hi', 0), stripImageLabel('Hi [图片×1]'), stripImageLabel('[图片×2]')], ['[图片×2]', 'Hi [图片×1]', 'Hi', 'Hi', '']);
  check('按文字找话术 ID', findScriptId(lib, amy, 'Yo THE FOX', settings), 'T3');
  // v0.14.0：删掉的用途变成参考素材，保留编号、图片、备注；去掉关键词和意图
  const old14 = [
    { id: 'T20', purpose: 'autoreply', keywords: 'price', intent: '问价', text: 'a', images: ['i1'], note: 'n' },
    { id: 'T21', purpose: 'replyfollow', round: 2, text: 'b' },
    { id: 'T22', purpose: 'custom:催发视频', text: 'c' },
    { id: 'T23', purpose: 'nudge', text: 'd' },
    { id: 'T24', purpose: 'reminder', text: 'e' },
  ].map(normalizeScript);
  check('删掉的用途 → 参考素材', old14.map((x) => `${x.id}:${purposeName(x)}:${x.round ?? ''}`), ['T20:参考素材:', 'T21:参考素材:', 'T22:参考素材:', 'T23:参考素材:', 'T24:参考素材:']);
  check('保留图片和备注，去掉关键词和意图', [old14[0].images, old14[0].note, 'keywords' in old14[0], 'intent' in old14[0]], [['i1'], 'n', false, false]);
  check('参考素材不会被选来发送', scriptsFor({ items: old14 }, 'reference', amy).length > 0 && scriptsFor({ items: old14 }, 'opener', amy).length === 0, true);
  check('用途选项和下拉框的值', [purposeOptions().map((o) => o[0]), fromPurposeKey('followup:3'), fromPurposeKey('autoreply').purpose], [['opener', 'followup:2', 'followup:3', 'followup:4', 'followup:5', 'reference'], { purpose: 'followup', round: 3 }, 'reference']);
  const total = 20;
  console.log(`scripts.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
