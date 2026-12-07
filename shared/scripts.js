// 话术库（v0.10.0 起替代设置里的开场白、跟进话术和自动回复规则）和品牌配置。
//
// 话术库存在 chrome.storage.local 的 script_library 键：{ version: 1, seq, items: [话术] }
// 话术：{
//   id（T1、T2……，只增不减，删除后不复用；从自动回复规则迁移来的保留原来的 r_ 开头 ID）,
//   name 名称, purpose 用途（opener 开场白 / followup 跟进 / replyfollow 回复后跟进 / autoreply 自动回复 / reminder 阶段提醒（手动发）/
//   nudge 停留提醒（自动发）/ custom:名称 自定义用途（设置 customPurposes，和阶段提醒一样只供手动使用，插件不会自动发）），
//   round 第几轮（跟进 2~5；回复后跟进 1~4）, stages 适用的合作阶段（空 = 全部）, brands 适用品牌（空 = 全部）,
//   keywords 关键词（自动回复匹配用，逗号分隔）, intent 意图描述（给 AI 用，可空）, lang 语言,
//   text 文字（支持变量）, note 备注, images 图片 id（0~5 张，图片在 IndexedDB）, enabled 启用
// }
// 品牌在设置 brands：[{ id, name, account, tags, videoReq, images（0~3 张）, link }]。
// 话术里的 {品牌名} {品牌账号} {品牌标签} {视频要求} {品牌链接} {合作标注} 按这位达人的「合作品牌」替换；
// 用到了品牌变量却找不到品牌配置时不发送（返回 error），避免发出缺字的消息。
//
// 图片：自动回复会在文字之后发图片（wa-js 驱动）；开场白、跟进、停留提醒、回复后跟进只发文字。
import { KEYS, get, update } from './storage.js';
import { renderTemplate, templateLibrary, enabledItems, splitTemplates } from './template.js';
import { coopOptions } from '../datasource/schema.js';

export const PURPOSE = Object.freeze({ OPENER: 'opener', FOLLOWUP: 'followup', REPLY_FOLLOW: 'replyfollow', AUTOREPLY: 'autoreply', REMINDER: 'reminder', NUDGE: 'nudge' });
// 阶段提醒：我手动发的；停留提醒：达人在某个阶段停留太久时插件自动发（设置 coopNudges）；
// 回复后跟进：达人回复过、我回了之后他又没动静时插件自动发（设置 replyFollowUpRounds）
export const PURPOSE_LABEL = Object.freeze({ opener: '开场白', followup: '跟进', replyfollow: '回复后跟进', autoreply: '自动回复', reminder: '阶段提醒', nudge: '停留提醒' });
export const MAX_REPLY_FOLLOW_ROUNDS = 4;
// 自定义用途：custom:名称（插件不会自动发送，和阶段提醒一样供手动使用、分类管理）
export const CUSTOM_PREFIX = 'custom:';
export const isCustomPurpose = (p) => typeof p === 'string' && p.startsWith(CUSTOM_PREFIX) && p.length > CUSTOM_PREFIX.length;
export const customPurposeKey = (name) => `${CUSTOM_PREFIX}${String(name ?? '').trim()}`;

/** 设置里的自定义用途名称（去重、去空、最长 20 字）。 */
export function customPurposeNames(settings) {
  return [...new Set((settings?.customPurposes || []).map((x) => String(x ?? '').trim().slice(0, 20)).filter(Boolean))].filter((x) => !Object.values(PURPOSE_LABEL).includes(x));
}

/** 用途在下拉框里的值：followup:2、replyfollow:1、custom:名称、其余就是 purpose。 */
export const purposeKey = (s) => (s.purpose === PURPOSE.FOLLOWUP ? `followup:${s.round || 2}` : s.purpose === PURPOSE.REPLY_FOLLOW ? `replyfollow:${s.round || 1}` : s.purpose);
export function fromPurposeKey(key) {
  const k = String(key ?? '');
  if (isCustomPurpose(k)) return { purpose: k, round: undefined };
  const [purpose, round] = k.split(':');
  if (purpose === PURPOSE.FOLLOWUP) return { purpose, round: Number(round) || 2 };
  if (purpose === PURPOSE.REPLY_FOLLOW) return { purpose, round: Number(round) || 1 };
  return { purpose, round: undefined };
}

/**
 * 用途的所有选项 [[值, 显示名]]：内置用途 + 设置里的自定义用途 + 话术库里出现过的自定义用途（例如从别人的 .zip 导入的）。
 */
export function purposeOptions(settings, items = []) {
  const builtIn = [
    ['opener', '开场白'],
    ...[2, 3, 4, 5].map((n) => [`followup:${n}`, `第 ${n} 轮跟进`]),
    ...[1, 2, 3, 4].map((n) => [`replyfollow:${n}`, `回复后第 ${n} 次跟进`]),
    ['autoreply', '自动回复'],
    ['reminder', '阶段提醒'],
    ['nudge', '停留提醒'],
  ];
  const names = [...customPurposeNames(settings)];
  for (const it of items) if (isCustomPurpose(it?.purpose)) names.push(it.purpose.slice(CUSTOM_PREFIX.length));
  return [...builtIn, ...[...new Set(names)].map((n) => [customPurposeKey(n), n])];
}
export const MAX_SCRIPT_IMAGES = 5;
export const MAX_BRAND_IMAGES = 3;
/** 话术「适用阶段」可选的合作阶段（设置里可以自定义）。 */
export const coopStageList = (settings) => coopOptions(settings).all;
export const BRAND_VARS = Object.freeze(['品牌名', '品牌账号', '品牌标签', '视频要求', '品牌链接', '合作标注']);
/** 合作标注的默认值：达人发合作视频时需要标明是合作（例如 TikTok 的「品牌合作内容」开关 + #ad）。 */
export const DEFAULT_DISCLOSURE = '#ad #gifted';

/** 用途的显示名：「第 2 轮跟进」等。 */
export function purposeName(script) {
  const p = script?.purpose;
  if (p === PURPOSE.FOLLOWUP) return `第 ${script.round || 2} 轮跟进`;
  if (p === PURPOSE.REPLY_FOLLOW) return `回复后第 ${script.round || 1} 次跟进`;
  if (isCustomPurpose(p)) return p.slice(CUSTOM_PREFIX.length);
  return PURPOSE_LABEL[p] || '未设置';
}

const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,，、]/)).map((s) => String(s).trim()).filter(Boolean);

/** 整理一条话术（补默认值、去掉多余字段）。 */
export function normalizeScript(s) {
  const custom = isCustomPurpose(s?.purpose) ? customPurposeKey(s.purpose.slice(CUSTOM_PREFIX.length).slice(0, 20)) : '';
  const purpose = custom && custom !== CUSTOM_PREFIX ? custom : Object.values(PURPOSE).includes(s?.purpose) ? s.purpose : PURPOSE.REMINDER;
  const round =
    purpose === PURPOSE.FOLLOWUP
      ? Math.min(5, Math.max(2, Number(s?.round) || 2))
      : purpose === PURPOSE.REPLY_FOLLOW
        ? Math.min(MAX_REPLY_FOLLOW_ROUNDS, Math.max(1, Number(s?.round) || 1))
        : undefined;
  return {
    id: String(s?.id || ''),
    name: String(s?.name ?? '').trim(),
    purpose,
    ...(round ? { round } : {}),
    stages: [...new Set(list(s?.stages))],
    brands: [...new Set(list(s?.brands))],
    keywords: String(s?.keywords ?? '').trim(),
    intent: String(s?.intent ?? '').trim(),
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
 * 开场白 → 开场白；第 2~5 轮跟进话术 → 第 N 轮跟进；自动回复规则 → 自动回复（保留原 ID 和关键词）。
 * 停用的照样迁移（enabled: false）。兜底话术仍在设置里（fallbackReplyText）。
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
        purpose: PURPOSE.AUTOREPLY,
        keywords: rule.keywords,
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
  const values = { 品牌名: brand?.name, 品牌账号: brand?.account, 品牌标签: brand?.tags, 视频要求: brand?.videoReq, 品牌链接: brand?.link, 合作标注: brand?.disclosure };
  const withBrand = raw.replace(/\{(品牌名|品牌账号|品牌标签|视频要求|品牌链接|合作标注)\}/g, (_, k) => values[k] || '');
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
    (s) => s.enabled && s.text && s.purpose === purpose && (![PURPOSE.FOLLOWUP, PURPOSE.REPLY_FOLLOW].includes(purpose) || !round || s.round === round) && appliesTo(s, record),
  );
}

/**
 * 选开场白：记录自带「话术模板」列时用它（ID 记为「记录自带」）；
 * 否则在适用的开场白里选：侧边栏选定了某条（greetingId）且适用就用它，否则随机。
 * 返回 { text, id } 或 { error }（没有可用的开场白 / 品牌没配置）。
 */
export function chooseOpener(record, settings, lib, random = Math.random) {
  const own = String(record?.话术模板 ?? '').trim();
  if (own) {
    const parts = splitTemplates(own);
    const picked = parts[Math.min(parts.length - 1, Math.floor(random() * parts.length))];
    return { ...renderScript({ id: '记录自带', text: picked }, record, settings), id: '记录自带' };
  }
  const pool = scriptsFor(lib, PURPOSE.OPENER, record);
  if (!pool.length) return { error: '没有可用的开场白：请在「话术管理」里添加（注意适用品牌和阶段），或在数据表的「话术模板」列填写', noScripts: true };
  const fixed = pool.find((s) => s.id === settings?.greetingId);
  const script = fixed || pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
  return { ...renderScript(script, record, settings), id: script.id };
}

/** 跟进候选（给 shared/followup.js 的 chooseFollowUp）：适用于这位客户的、启用的跟进话术，已替换变量。 */
export function followUpCandidates(lib, record, settings) {
  return scriptsFor(lib, PURPOSE.FOLLOWUP, record).map((s) => ({ id: s.id, round: s.round, ...renderScript(s, record, settings) }));
}

/** 这条记录所有可能发过的开场白（断点续发时核对聊天记录用；包括停用的）。 */
export function allOpenerTexts(record, settings, lib) {
  const own = String(record?.话术模板 ?? '').trim();
  const scripts = own ? [{ id: '记录自带', text: own }] : lib.items.filter((s) => s.purpose === PURPOSE.OPENER && appliesTo(s, record));
  return scripts.map((s) => renderScript(s, record, settings).text).filter(Boolean);
}

/** 自动回复规则（给 shared/replies.js 的 decideReply 用）：适用于这条记录的、启用的自动回复话术。 */
export function autoReplyRules(lib, record, settings) {
  return scriptsFor(lib, PURPOSE.AUTOREPLY, record)
    .map((s) => ({ id: s.id, keywords: s.keywords, reply: renderScript(s, record, settings).text || '', enabled: true }))
    .filter((r) => r.reply);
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
  check('迁移：保留原 ID', lib.items.map((s) => `${s.id}:${purposeName(s)}:${s.enabled}`), ['T1:开场白:true', 'T2:开场白:false', 'T3:开场白:true', 'T4:第 2 轮跟进:true', 'T5:第 3 轮跟进:true', 'r_abc:自动回复:true']);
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
  check('记录自带模板优先', chooseOpener({ ...amy, 话术模板: '专属 {客户名}' }, settings, lib), { text: '专属 Amy', id: '记录自带' });
  check('按文字找话术 ID', findScriptId(lib, amy, 'Yo THE FOX', settings), 'T3');
  check('自动回复规则', autoReplyRules(lib, amy, settings), [{ id: 'r_abc', keywords: '价格, price', reply: '$10', enabled: true }]);
  // 自定义用途、回复后跟进
  const cu = normalizeScript({ id: 'C1', purpose: 'custom:催发视频', text: 'x', round: 3 });
  const rf = normalizeScript({ id: 'R1', purpose: 'replyfollow', round: 9, text: 'y' });
  check('自定义用途和回复后跟进', [cu.purpose, cu.round, purposeName(cu), rf.round, purposeName(rf), purposeKey(rf), normalizeScript({ purpose: 'custom:' }).purpose], ['custom:催发视频', undefined, '催发视频', 4, '回复后第 4 次跟进', 'replyfollow:4', 'reminder']);
  check(
    '用途选项（设置 + 话术库里的自定义用途，去重，不和内置重名）',
    purposeOptions({ customPurposes: ['催发视频', ' ', '开场白', '催发视频'] }, [cu, normalizeScript({ purpose: 'custom:节日问候', text: 'z' })]).slice(-2),
    [['custom:催发视频', '催发视频'], ['custom:节日问候', '节日问候']],
  );
  const total = 14;
  console.log(`scripts.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
