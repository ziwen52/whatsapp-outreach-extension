// v0.14.0 升级迁移（只删除、不新增数据）：
// - 设置里本版删掉的键（REMOVED_SETTINGS）从 storage 清掉；
// - 话术库：被删用途的话术（自动回复、阶段提醒、停留提醒、回复后跟进、自定义用途）改为「参考素材」，保留编号、文字和图片，
//   去掉关键词、意图描述；不删除任何话术和图片；
// - coop_state 去掉停留提醒、回复后跟进的状态；ai_state 去掉 AI 建议和 AI 判断记录；
// - AI 只剩 OpenAI 兼容接口：以前用的是 Anthropic（或没选过服务商、接口地址空着）的，关掉 AI 开关，等我在设置页填接口地址和模型。
// 每次后台启动都跑一遍（检查有没有残留，没有就什么都不写），重复执行结果相同。
// 不改 sendDriver：已经存过设置的用户保持原来的驱动（新用户默认 wa-js）。
// 数据表（本地和飞书）不动：表格里已有的列和数据保留。
//
// v0.15.0 升级迁移（migrateV015，在 migrateV014 之后，同样可重复运行）：
// - 拒绝词：还是旧默认值（含 no thanks、not interested、不需要）的换成新默认值（只留明确拒绝的说法），改过的不动；
// - 话术的「适用阶段」：旧合作阶段名换成新流程里的名字（去重）；
// - 数据表的合作阶段：先备份旧值（coop_stage_backup_v015，设置页可导出），再写回新名字（datasource/index.js 的 migrateOldStages）；
//   飞书表格写不进去（没联网、凭证不对）的下次启动再试，在那之前读的时候按新名字处理。
// 旧版因为「不感兴趣」加进黑名单的号码不自动移除（CHANGELOG 里说明了怎么手动移除）。
//
// v0.18.0 升级迁移（migrateV018，在 migrateV015 之后，同样可重复运行）：
// - 数据表：删掉的五个审核阶段（资料待审核、待验证视频、视频待审核、待填报名、报名待确认）先备份（coop_stage_backup_v018），
//   再写回「收集资料」并补上三项资料的审核状态（datasource/index.js 的 migrateV018Stages；飞书缺审核列的存在本机）；
// - coop_state：进入阶段的时间（stageAt）里的旧阶段改成收集资料，原来在关卡里等的时间记成对应资料的「待审核」时间（reviewAt），
//   回访记下的阶段（revisit[号码].stage）换新名字；
// - 话术「适用阶段」里的旧名字由 migrateLibraryStages 换成收集资料（去重，和 v0.15 共用对照表）；
// - AI 回复规则里以删掉的阶段命名的小节不动，在设置页标黄、不发给 AI，等我合并进「## 收集资料」。
// 「阶段变化」历史事件保留旧名字（报表按旧名字统计那段时间）。
import { KEYS, get, update, REMOVED_SETTINGS, DEFAULT_SETTINGS, OLD_DEFAULT_REFUSAL } from '../shared/storage.js';
import { OLD_STAGE_MAP, mapOldStage, REMOVED_STAGES_V018, V018_REVIEW_MAP, REVIEW_COL, REVIEW } from '../datasource/schema.js';
import { migrateOldStages, migrateV018Stages } from '../datasource/index.js';
import { normalizeScript } from '../shared/scripts.js';
import { REMOVED_COOP_FIELDS, patchCoopState } from '../shared/coop-state.js';
import { REMOVED_AI_FIELDS } from '../shared/ai.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('升级');

/** 设置：删掉的键清掉；用 Anthropic 的关掉 AI。返回改动说明（没改动返回空数组）。纯函数，方便自测。 */
export function migrateSettings(cur) {
  if (!cur || typeof cur !== 'object') return { value: cur, notes: [] };
  const value = { ...cur };
  const notes = [];
  // v0.17.0：影子模式开关换成 AI 工作模式（开着影子模式的升级后仍是影子模式）；要在删掉 aiShadowMode 之前转换
  if (value.aiShadowMode === true && !value.aiMode) {
    value.aiMode = 'shadow';
    notes.push('影子模式开关换成了「AI 工作模式」：影子模式');
  }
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

/** v0.15.0 的设置：旧默认拒绝词换成新默认值。纯函数。 */
export function migrateSettingsV015(cur) {
  if (!cur || typeof cur !== 'object') return { value: cur, notes: [] };
  const norm = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  if (Object.hasOwn(cur, 'refusalKeywords') && norm(cur.refusalKeywords) === norm(OLD_DEFAULT_REFUSAL)) {
    return { value: { ...cur, refusalKeywords: DEFAULT_SETTINGS.refusalKeywords }, notes: ['拒绝词换成新的默认值（只留明确拒绝的说法）'] };
  }
  return { value: cur, notes: [] };
}

/** v0.15.0 的话术库：「适用阶段」里的旧合作阶段名换成新名字。纯函数，返回 { value, changed }。 */
export function migrateLibraryStages(lib) {
  if (!lib || !Array.isArray(lib.items)) return { value: lib, changed: 0 };
  let changed = 0;
  const items = lib.items.map((it) => {
    if (!Array.isArray(it.stages) || !it.stages.some((x) => OLD_STAGE_MAP[String(x).trim()])) return it;
    changed += 1;
    return { ...it, stages: [...new Set(it.stages.map(mapOldStage))] };
  });
  return { value: changed ? { ...lib, items } : lib, changed };
}

export async function migrateV015() {
  const notes = [];
  const settings = await get(KEYS.SETTINGS, null);
  if (settings && migrateSettingsV015(settings).notes.length) {
    notes.push(...(await update(KEYS.SETTINGS, {}, (cur) => {
      const m = migrateSettingsV015(cur);
      return { value: m.value, result: m.notes };
    })));
  }
  const lib = await get(KEYS.SCRIPTS, null);
  if (lib && migrateLibraryStages(lib).changed) {
    const n = await update(KEYS.SCRIPTS, null, (cur) => {
      const m = migrateLibraryStages(cur);
      return { value: m.value, result: m.changed };
    });
    if (n) notes.push(`${n} 条话术的适用阶段换成新流程里的名字`);
  }
  const res = await migrateOldStages();
  if (res.local) notes.push(`本地数据表 ${res.local} 条的合作阶段换成新流程（旧值已备份）`);
  if (res.feishu) notes.push(`飞书表格 ${res.feishu} 条的合作阶段换成新流程（旧值已备份）`);
  if (res.errors.length) log.warn(`合作阶段迁移有 ${res.errors.length} 条没写进去，下次启动再试`, res.errors.slice(0, 5).join('；'));
  if (notes.length) log.info(`升级到 v0.15.0：${notes.join('；')}`);
  return notes;
}

/**
 * v0.18.0 的 coop_state：stageAt 里的旧阶段 → 收集资料（关卡里开始等的时间记成对应资料的待审核时间），revisit 的阶段换新名字。
 * 纯函数，返回 { value: { stageAt, reviewAt, revisit }, changed }。
 */
export function migrateCoopStateV018(state) {
  const stageAt = { ...(state?.stageAt || {}) };
  const reviewAt = { ...(state?.reviewAt || {}) };
  const revisit = { ...(state?.revisit || {}) };
  let changed = 0;
  for (const [phone, entry] of Object.entries(stageAt)) {
    const old = String(entry?.stage ?? '').trim();
    if (!REMOVED_STAGES_V018.includes(old)) continue;
    stageAt[phone] = { ...entry, stage: mapOldStage(old) };
    const pending = Object.entries(V018_REVIEW_MAP[old] || {}).filter(([, v]) => v === REVIEW.PENDING);
    if (pending.length && Number.isFinite(entry.at)) {
      const mine = { ...(reviewAt[phone] || {}) };
      for (const [k] of pending) if (!Number.isFinite(mine[REVIEW_COL[k]])) mine[REVIEW_COL[k]] = entry.at;
      reviewAt[phone] = mine;
    }
    changed += 1;
  }
  for (const [phone, entry] of Object.entries(revisit)) {
    const old = String(entry?.stage ?? '').trim();
    if (!OLD_STAGE_MAP[old]) continue;
    revisit[phone] = { ...entry, stage: mapOldStage(old) };
    changed += 1;
  }
  return { value: { stageAt, reviewAt, revisit }, changed };
}

export async function migrateV018() {
  const notes = [];
  const res = await migrateV018Stages();
  if (res.local) notes.push(`本地数据表 ${res.local} 条删掉的审核阶段改成「收集资料」并补上审核状态（旧值已备份）`);
  if (res.feishu) notes.push(`飞书表格 ${res.feishu} 条删掉的审核阶段改成「收集资料」并补上审核状态（旧值已备份）`);
  if (res.errors.length) log.warn(`v0.18 合作阶段迁移有 ${res.errors.length} 条没写进去，下次启动再试`, res.errors.slice(0, 5).join('；'));
  const n = await patchCoopState((s) => {
    const m = migrateCoopStateV018(s);
    return m.changed ? { ...m.value, result: m.changed } : { result: 0 };
  });
  if (n) notes.push(`${n} 条进入阶段时间 / 回访换成新阶段`);
  if (notes.length) log.info(`升级到 v0.18.0：${notes.join('；')}`);
  return notes;
}

/**
 * v0.18.2 删掉了「意向」：AI 测试用例里的 intent（当前意向）和 expectIntent（期望意向）去掉。
 * 设置里的 intentOptions 在 REMOVED_SETTINGS 里，由 migrateV014 清掉；数据表里的意向列和值不动。可重复运行。
 */
export function stripTestIntents(list) {
  if (!Array.isArray(list)) return { value: list, changed: 0 };
  let changed = 0;
  const value = list.map((t) => {
    if (!t || (!('intent' in t) && !('expectIntent' in t))) return t;
    changed += 1;
    const { intent, expectIntent, ...rest } = t;
    return rest;
  });
  return { value, changed };
}

export async function migrateV0182() {
  const n = await update(KEYS.AI_TESTS, [], (list) => {
    const m = stripTestIntents(list);
    return m.changed ? { value: m.value, result: m.changed } : { value: list, result: 0 };
  });
  if (n) log.info(`升级到 v0.18.2：${n} 个 AI 测试用例去掉了意向`);
  return n;
}

// ---- 自测 ----
// 运行方式（在项目根目录）：node -e "import('./background/migrate.js').then(m => m.runSelfTests())"
export function runSelfTests() {
  const failures = [];
  let total = 0;
  const check = (name, ok, detail) => {
    total += 1;
    if (!ok) failures.push({ name, detail });
  };
  const s1 = migrateSettings({ dailyLimit: 30, coopNudges: {}, customPurposes: ['x'], intentOptions: ['高'], autoAdvanceEnabled: true, receivedKeywords: 'got it', aiProvider: 'anthropic', aiEnabled: true, aiEndpoint: '', aiModel: 'claude-opus-5-5', sendDriver: 'dom' });
  check(
    '设置：清掉删除的键，保留其他，驱动不改',
    !('coopNudges' in s1.value) && !('customPurposes' in s1.value) && !('autoAdvanceEnabled' in s1.value) && !('receivedKeywords' in s1.value) && !('aiProvider' in s1.value) && s1.value.dailyLimit === 30 && s1.value.sendDriver === 'dom',
    s1,
  );
  check('设置：以前用 Claude → 关掉 AI、清掉模型', s1.value.aiEnabled === false && s1.value.aiModel === '' && s1.notes.length === 2, s1);
  const s2 = migrateSettings({ aiProvider: 'openai', aiEnabled: true, aiEndpoint: 'https://api.example.com/v1/chat/completions', aiModel: 'm1' });
  check('设置：OpenAI 兼容的保持开启', s2.value.aiEnabled === true && s2.value.aiModel === 'm1' && s2.value.aiEndpoint.startsWith('https://api.example.com'), s2);
  check('设置：没有残留时不改', migrateSettings({ dailyLimit: 30 }).notes.length === 0);
  const s3 = migrateSettings({ aiShadowMode: true, aiEnabled: true });
  const s4 = migrateSettings({ aiShadowMode: false });
  check('v0.17 设置：开着影子模式 → aiMode shadow，删掉旧开关；关着的不设', s3.value.aiMode === 'shadow' && !('aiShadowMode' in s3.value) && s3.value.aiEnabled === true && !('aiMode' in s4.value) && !('aiShadowMode' in s4.value) && migrateSettings(s3.value).notes.length === 0, [s3, s4]);
  check('设置：意向选项 v0.18.2 删掉', !('intentOptions' in s1.value), s1.value);
  const st = stripTestIntents([{ id: 't1', stage: '收集资料', intent: '高', expectIntent: '高', expectAction: 'reply' }, { id: 't2', expectAction: 'wait' }]);
  check('测试用例：去掉意向，其他不动', st.changed === 1 && JSON.stringify(st.value) === JSON.stringify([{ id: 't1', stage: '收集资料', expectAction: 'reply' }, { id: 't2', expectAction: 'wait' }]) && stripTestIntents(st.value).changed === 0, st);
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
  // v0.15.0
  const r1 = migrateSettingsV015({ refusalKeywords: 'stop, unsubscribe, no thanks, not interested, 不需要, 别发了' });
  check('v0.15 拒绝词：旧默认值换成新默认值', r1.value.refusalKeywords === DEFAULT_SETTINGS.refusalKeywords && !/不需要|no thanks/.test(r1.value.refusalKeywords) && r1.notes.length === 1, r1);
  const r2 = migrateSettingsV015({ refusalKeywords: 'stop, 不需要, 滚' });
  check('v0.15 拒绝词：改过的不动', r2.value.refusalKeywords === 'stop, 不需要, 滚' && r2.notes.length === 0, r2);
  const lib2 = { items: [{ id: 'T1', stages: ['有意向', '已确认', '待寄样'] }, { id: 'T2', stages: [] }, { id: 'T3', stages: ['收集资料'] }] };
  const l2 = migrateLibraryStages(lib2);
  check('v0.15 话术适用阶段：旧名换新名并去重，新名不动', l2.changed === 1 && l2.value.items[0].stages.join() === '收集资料,人工讲解' && l2.value.items[2].stages.join() === '收集资料' && migrateLibraryStages(l2.value).changed === 0, l2.value);
  check('v0.15 旧阶段对照表', ['有意向', '已确认', '待寄样', '已寄样', '视频已发布', '已完成', '已建联', '已收货', '不感兴趣', '不符合要求'].map(mapOldStage).join(), '收集资料,人工讲解,人工讲解,已下单,已收货,已收货,已建联,已收货,不感兴趣,不符合要求');
  check('v0.18 旧阶段对照表', ['资料待审核', '待验证视频', '视频待审核', '待填报名', '报名待确认', '人工讲解'].map(mapOldStage).join() === '收集资料,收集资料,收集资料,收集资料,收集资料,人工讲解');
  const l3 = migrateLibraryStages({ items: [{ id: 'T1', stages: ['资料待审核', '收集资料', '待填报名', '已下单'] }] });
  check('v0.18 话术适用阶段：删掉的阶段并进收集资料', l3.value.items[0].stages.join() === '收集资料,已下单', l3.value);
  const c3 = migrateCoopStateV018({ stageAt: { 15550001: { stage: '视频待审核', at: 100 }, 15550002: { stage: '已下单', at: 5 }, 15550003: { stage: '资料待审核', at: 7 } }, reviewAt: {}, revisit: { 15550001: { stage: '待填报名', due: 1 } } });
  check(
    'v0.18 coop_state：阶段换新名，关卡等待时间记成待审核时间，回访阶段换新名',
    JSON.stringify([c3.changed, c3.value.stageAt[15550001].stage, c3.value.stageAt[15550002].stage, c3.value.reviewAt[15550001]?.['视频审核'], c3.value.reviewAt[15550003]?.['主页审核'], c3.value.revisit[15550001].stage, migrateCoopStateV018(c3.value).changed]) ===
      JSON.stringify([3, '收集资料', '已下单', 100, 7, '收集资料', 0]),
    c3.value,
  );
  console.log(`migrate.js 自测：通过 ${total - failures.length}/${total}`);
  for (const f of failures) console.error('  失败：', JSON.stringify(f));
  return { passed: total - failures.length, failed: failures.length, failures };
}
