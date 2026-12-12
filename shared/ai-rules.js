// AI 的两份规则（v0.16.0）：「判断规则」「回复规则」，存在 ai_rules 键。
// 每次保存记版本号和时间，保留最近 10 个版本，可以回退（回退也算一次保存，版本号继续加）。
// 没保存过时用示例规则（版本 0）。规则文字只存在本机，不写调试日志。
import { KEYS, get, update } from './storage.js';
import { DEFAULT_JUDGE_RULES, DEFAULT_REPLY_RULES } from './ai-reply.js';

export const RULE_HISTORY_MAX = 10;
export const RULE_MAX_CHARS = 20000;

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    judge: typeof r.judge === 'string' ? r.judge : DEFAULT_JUDGE_RULES,
    reply: typeof r.reply === 'string' ? r.reply : DEFAULT_REPLY_RULES,
    version: Number(r.version) || 0,
    savedAt: Number(r.savedAt) || 0,
    history: Array.isArray(r.history) ? r.history.filter((h) => h && typeof h.judge === 'string' && typeof h.reply === 'string').slice(-RULE_HISTORY_MAX) : [],
  };
}

/** 当前规则：{ judge, reply, version, savedAt, history: [{ version, savedAt, judge, reply, restoredFrom? }] }。 */
export async function getRules() {
  return normalize(await get(KEYS.AI_RULES, null));
}

/** 纯函数：保存一个新版本（内容没变就不加版本）。 */
export function withNewVersion(current, { judge, reply, restoredFrom }, now = Date.now()) {
  const cur = normalize(current);
  const j = String(judge ?? '').slice(0, RULE_MAX_CHARS);
  const r = String(reply ?? '').slice(0, RULE_MAX_CHARS);
  if (cur.version && j === cur.judge && r === cur.reply) return { rules: cur, changed: false };
  const version = cur.version + 1;
  const entry = { version, savedAt: now, judge: j, reply: r, ...(restoredFrom ? { restoredFrom } : {}) };
  return { rules: { judge: j, reply: r, version, savedAt: now, history: [...cur.history, entry].slice(-RULE_HISTORY_MAX) }, changed: true };
}

export function saveRules({ judge, reply }) {
  return update(KEYS.AI_RULES, null, (raw) => {
    const { rules, changed } = withNewVersion(raw, { judge, reply });
    return { value: rules, result: { version: rules.version, changed } };
  });
}

/** 回退到历史里的某个版本：内容换回去，存成新版本。 */
export function restoreRules(version) {
  return update(KEYS.AI_RULES, null, (raw) => {
    const cur = normalize(raw);
    const h = cur.history.find((x) => x.version === Number(version));
    if (!h) throw new Error(`找不到版本 ${version}`);
    const { rules } = withNewVersion(cur, { judge: h.judge, reply: h.reply, restoredFrom: h.version });
    return { value: rules, result: { version: rules.version } };
  });
}

export function runSelfTests() {
  const results = [];
  const check = (name, got, want) => results.push({ name, ok: JSON.stringify(got) === JSON.stringify(want), got, want });
  let r = normalize(null);
  check('没保存过：示例规则、版本 0', [r.version, r.judge === DEFAULT_JUDGE_RULES, r.reply === DEFAULT_REPLY_RULES], [0, true, true]);
  let out = withNewVersion(r, { judge: r.judge, reply: r.reply }, 1);
  check('第一次保存（即使没改示例）也记版本 1', [out.changed, out.rules.version, out.rules.history.length], [true, 1, 1]);
  out = withNewVersion(out.rules, { judge: r.judge, reply: r.reply }, 2);
  check('内容没变不加版本', [out.changed, out.rules.version], [false, 1]);
  r = out.rules;
  for (let i = 2; i <= 13; i++) r = withNewVersion(r, { judge: `j${i}`, reply: `r${i}` }, i).rules;
  check('保留最近 10 个版本', [r.version, r.history.length, r.history[0].version, r.history.at(-1).version], [13, 10, 4, 13]);
  const back = withNewVersion(r, { judge: 'j5', reply: 'r5', restoredFrom: 5 }, 99).rules;
  check('回退存成新版本', [back.version, back.judge, back.history.at(-1).restoredFrom], [14, 'j5', 5]);
  const failed = results.filter((x) => !x.ok);
  console.log(`ai-rules.js 自测：通过 ${results.length - failed.length}/${results.length}`);
  for (const f of failed) console.error('  失败：', f.name, JSON.stringify(f.got), '应为', JSON.stringify(f.want));
  return { passed: results.length - failed.length, failed: failed.length };
}
