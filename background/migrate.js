// v0.14.0 升级迁移（只删除、不新增数据）：
// - 设置里本版删掉的键（REMOVED_SETTINGS）从 storage 清掉；
// - 话术库：被删用途的话术（自动回复、阶段提醒、停留提醒、回复后跟进、自定义用途）改为「参考素材」，保留编号、文字和图片，
//   去掉关键词、意图描述；不删除任何话术和图片；
// - coop_state 去掉停留提醒、回复后跟进的状态；ai_state 去掉 AI 建议和 AI 判断记录；
// - AI 只剩 OpenAI 兼容接口：以前用的是 Anthropic（或没选过服务商、接口地址空着）的，关掉 AI 开关，等我在设置页填接口地址和模型。
// 每次后台启动都跑一遍（检查有没有残留，没有就什么都不写），重复执行结果相同。
// 不改 sendDriver：已经存过设置的用户保持原来的驱动（新用户默认 wa-js）。
// 数据表（本地和飞书）不动：意向列不再读写，但表格里已有的列和数据保留。
import { KEYS, get, update, REMOVED_SETTINGS } from '../shared/storage.js';
import { normalizeScript } from '../shared/scripts.js';
import { REMOVED_COOP_FIELDS } from '../shared/coop-state.js';
import { REMOVED_AI_FIELDS } from '../shared/ai.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('升级');

/** 设置：删掉的键清掉；用 Anthropic 的关掉 AI。返回改动说明（没改动返回空数组）。纯函数，方便自测。 */
export function migrateSettings(cur) {
  if (!cur || typeof cur !== 'object') return { value: cur, notes: [] };
  const value = { ...cur };
  const notes = [];
  const removed = REMOVED_SETTINGS.filter((k) => Object.hasOwn(value, k));
  const wasAnthropic = Object.hasOwn(value, 'aiProvider') && value.aiProvider !== 'openai';
  for (const k of removed) delete value[k];
  if (removed.length) notes.push(`清掉 ${removed.length} 项已删除的设置`);
  if (wasAnthropic) {
    // 以前用 Claude：接口地址空着（= Anthropic 默认地址）或填的就是 Anthropic 的，不能直接当 OpenAI 兼容接口用
    if (!String(value.aiEndpoint || '').trim() || /anthropic\.com/i.test(String(value.aiEndpoint))) value.aiEndpoint = '';
    if (/^claude-/i.test(String(value.aiModel || ''))) value.aiModel = '';
    if (value.aiEnabled) {
      value.aiEnabled = false;
      notes.push('AI 只支持 OpenAI 兼容接口了，已关闭 AI 开关，请在设置页填写接口地址和模型');
    }
  }
  return { value, notes };
}

/** 话术库：读取时已经按新用途整理（normalizeScript），这里把整理后的结果写回，去掉旧字段。 */
export function migrateLibrary(lib) {
  if (!lib || !Array.isArray(lib.items)) return { value: lib, changed: 0 };
  let changed = 0;
  const items = lib.items.map((it) => {
    const next = { ...it, ...normalizeScript(it) };
    for (const k of ['keywords', 'intent']) delete next[k];
    if (it.purpose !== next.purpose || 'keywords' in it || 'intent' in it || ('round' in it && !('round' in next))) changed += 1;
    if (!('round' in normalizeScript(it))) delete next.round;
    return next;
  });
  return { value: { ...lib, items }, changed };
}

const dropFields = (obj, fields) => {
  if (!obj || typeof obj !== 'object') return { value: obj, changed: false };
  const hit = fields.filter((k) => Object.hasOwn(obj, k));
  if (!hit.length) return { value: obj, changed: false };
  const value = { ...obj };
  for (const k of hit) delete value[k];
  return { value, changed: true };
};

export async function migrateV014() {
  const notes = [];
  // 只在有残留时才写，避免每次启动都触发「设置已变更」
  const settings = await get(KEYS.SETTINGS, null);
  if (settings && migrateSettings(settings).notes.length) {
    const res = await update(KEYS.SETTINGS, {}, (cur) => {
      const m = migrateSettings(cur);
      return { value: m.value, result: m.notes };
    });
    notes.push(...res);
  }
  const lib = await get(KEYS.SCRIPTS, null);
  if (lib && migrateLibrary(lib).changed) {
    const n = await update(KEYS.SCRIPTS, null, (cur) => {
      const m = migrateLibrary(cur);
      return { value: m.value, result: m.changed };
    });
    if (n) notes.push(`${n} 条话术改为「参考素材」或去掉了关键词 / 意图描述（编号和图片不变）`);
  }
  for (const [key, fields, label] of [
    [KEYS.COOP_STATE, REMOVED_COOP_FIELDS, '停留提醒和回复后跟进的状态'],
    [KEYS.AI_STATE, REMOVED_AI_FIELDS, 'AI 建议和 AI 判断记录'],
  ]) {
    const cur = await get(key, null);
    if (!dropFields(cur, fields).changed) continue;
    await update(key, null, (v) => ({ value: dropFields(v, fields).value }));
    notes.push(`清掉${label}`);
  }
  if (notes.length) log.info(`升级到 v0.14.0：${notes.join('；')}`);
  return notes;
}

// ---- 自测 ----
// 运行方式（在项目根目录）：node -e "import('./background/migrate.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  const check = (name, ok, detail) => {
    if (!ok) failures.push({ name, detail });
  };
  const s1 = migrateSettings({ dailyLimit: 30, coopNudges: {}, customPurposes: ['x'], intentOptions: ['高'], aiProvider: 'anthropic', aiEnabled: true, aiEndpoint: '', aiModel: 'claude-opus-5-5', sendDriver: 'dom' });
  check(
    '设置：清掉删除的键，保留其他，驱动不改',
    !('coopNudges' in s1.value) && !('customPurposes' in s1.value) && !('intentOptions' in s1.value) && !('aiProvider' in s1.value) && s1.value.dailyLimit === 30 && s1.value.sendDriver === 'dom',
    s1,
  );
  check('设置：以前用 Claude → 关掉 AI、清掉模型', s1.value.aiEnabled === false && s1.value.aiModel === '' && s1.notes.length === 2, s1);
  const s2 = migrateSettings({ aiProvider: 'openai', aiEnabled: true, aiEndpoint: 'https://api.example.com/v1/chat/completions', aiModel: 'm1' });
  check('设置：OpenAI 兼容的保持开启', s2.value.aiEnabled === true && s2.value.aiModel === 'm1' && s2.value.aiEndpoint.startsWith('https://api.example.com'), s2);
  check('设置：没有残留时不改', migrateSettings({ dailyLimit: 30 }).notes.length === 0);
  const lib = {
    version: 1,
    seq: 30,
    items: [
      { id: 'T1', purpose: 'opener', text: 'Hi', images: [], enabled: true, stages: [], brands: [], keywords: '', intent: '' },
      { id: 'T2', purpose: 'autoreply', text: 'price $0', keywords: 'price', intent: '问价', images: ['img1', 'img2'], enabled: true, stages: ['有意向'], brands: [] },
      { id: 'T3', purpose: 'replyfollow', round: 2, text: 'b', images: [], enabled: false, stages: [], brands: [] },
      { id: 'T4', purpose: 'custom:催发视频', text: 'c', images: ['img3'], enabled: true, stages: [], brands: [] },
      { id: 'T5', purpose: 'followup', round: 3, text: 'd', images: [], enabled: true, stages: [], brands: [] },
    ],
  };
  const m = migrateLibrary(lib);
  const by = Object.fromEntries(m.value.items.map((x) => [x.id, x]));
  check(
    '话术库：删掉的用途 → 参考素材，编号、条数、图片、启用状态不变',
    m.value.items.length === 5 && m.value.seq === 30 && by.T2.purpose === 'reference' && by.T2.images.join() === 'img1,img2' && by.T3.purpose === 'reference' && by.T3.enabled === false && !('round' in by.T3) && by.T4.purpose === 'reference' && by.T4.images[0] === 'img3',
    m.value.items,
  );
  check('话术库：开场白和跟进不变，去掉关键词和意图', by.T1.purpose === 'opener' && by.T5.purpose === 'followup' && by.T5.round === 3 && !('keywords' in by.T2) && !('intent' in by.T1), m.value.items);
  check('话术库：再跑一次没有改动', migrateLibrary(m.value).changed === 0, migrateLibrary(m.value));
  check('清掉 coop_state / ai_state 的旧字段', dropFields({ takeover: {}, stageSince: {}, replyFollow: {} }, REMOVED_COOP_FIELDS).value.takeover && !('stageSince' in dropFields({ stageSince: {} }, REMOVED_COOP_FIELDS).value) && !dropFields({ usage: {} }, REMOVED_AI_FIELDS).changed);
  const total = 8;
  console.log(`migrate.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
