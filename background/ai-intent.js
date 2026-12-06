// 自动回复关键词没命中时，用 AI 识别达人意图（background/autoreply.js 在锁外调用 aiFallback）。
//
// - 发给 AI：达人最近几条消息、当前合作阶段、可选阶段、当前阶段还没回复过的自动回复话术（编号、名称、意图描述、关键词）。
// - AI 只能从列表里选话术编号（Anthropic 用结构化输出限定，返回后再校验一次），不能自己写回复。
// - 置信度 ≥ 设置的门槛（默认 0.8）→ 按正常自动回复流程排队发送（同样的等待时间、次数上限、人工接管检查）；
//   否则不发，弹桌面通知，侧边栏「AI 建议」里显示建议，由我一键确认发送。
// - AI 建议的合作阶段只显示在侧边栏，由我确认后才修改，不自动改阶段。
// - 「AI 草稿」（默认关闭）：没有可以自动发的话术时，AI 按话术库的语气起草一条回复，只显示在侧边栏，必须由我确认后发送。
// - AI 超时 / 失败 = 没匹配（按原来的「没有匹配的话术」通知）。
// - 每次 AI 判断都记进 ai_state.log（号码后四位、消息摘要、选中的话术、置信度、理由、结果）；运行日志只记话术编号和置信度。
import * as ds from '../datasource/index.js';
import { coopOptions } from '../datasource/index.js';
import { getSettings } from '../shared/storage.js';
import { aiConfig, patchAiState, getAiState, addAiLog, summarize, SUGGESTIONS_LIMIT } from '../shared/ai.js';
import { addAction } from '../shared/coop-state.js';
import { recognizeIntent, draftReply } from './ai.js';
import { queueReply } from './autoreply.js';
import * as coop from './coop.js';
import { createLogger } from '../shared/logger.js';

const log = createLogger('AI');
const NOTIFY_MS = 10 * 60_000;
const last4 = (phone) => String(phone || '').slice(-4);

/** 存一条等我确认的建议（同一个达人只保留最新一条）。 */
async function addSuggestion(s) {
  const id = `ai_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await patchAiState((st) => ({ suggestions: [{ id, at: Date.now(), ...s }, ...st.suggestions.filter((x) => x.phone !== s.phone)].slice(0, SUGGESTIONS_LIMIT) }));
  return id;
}

/**
 * ctx：{ phone, chatId, name, stage, messages, combined, candidates: [{ id, name, intent, keywords, reply, images }], samples }
 */
export async function aiFallback(ctx) {
  const settings = await getSettings();
  const cfg = aiConfig(settings);
  const stages = coopOptions(settings).all;
  const summary = summarize(ctx.combined);
  const entry = { phone: last4(ctx.phone), name: ctx.name || '', summary, stage: ctx.stage, candidates: ctx.candidates.length };

  // 1. 从话术列表里选
  let result = null;
  if (cfg.intentEnabled && ctx.candidates.length) {
    try {
      result = await recognizeIntent({ messages: ctx.messages, stage: ctx.stage, stages, scripts: ctx.candidates }, settings);
    } catch (err) {
      log.step('AI 识别意图失败，按没匹配处理', { phone: ctx.phone, level: 'warn', result: err.message });
      await addAiLog({ ...entry, result: `失败：${err.message}` });
      await notifyNoMatch(ctx, settings, `AI 识别失败（${err.message}）`);
      return;
    }
  }
  const chosen = result?.scriptId ? ctx.candidates.find((c) => c.id === result.scriptId) : null;
  const confident = Boolean(chosen && result.confidence >= cfg.threshold);
  const base = {
    ...entry,
    scriptId: chosen?.id || '',
    scriptName: chosen?.name || '',
    confidence: result ? result.confidence : null,
    reason: result?.reason || '',
    suggestedStage: result?.stage || '',
    tokens: result?.usage ? result.usage.input + result.usage.output : 0,
  };

  if (confident) {
    const why = await queueReply({
      phone: ctx.phone,
      chatId: ctx.chatId,
      name: ctx.name,
      ruleId: chosen.id,
      ruleLabel: chosen.name,
      text: chosen.reply,
      images: chosen.images,
      stage: ctx.stage,
      via: 'ai',
    });
    log.step('AI 识别意图', { phone: ctx.phone, result: `${chosen.id} 置信度 ${result.confidence.toFixed(2)} → ${why ? `没有发送：${why}` : '自动回复'}` });
    await addAiLog({ ...base, result: why ? `没有发送：${why}` : '自动回复' });
    // 建议的阶段不自动改，放进侧边栏等我确认
    if (result.stage) await addSuggestion({ phone: ctx.phone, chatId: ctx.chatId, name: ctx.name, stage: ctx.stage, summary, suggestedStage: result.stage, reason: result.reason, confidence: result.confidence });
    return;
  }

  // 2. 没有把握：不发，等我确认（可选 AI 草稿）
  let draft = '';
  let draftError = '';
  if (cfg.draftEnabled) {
    try {
      draft = await draftReply({ messages: ctx.messages, stage: ctx.stage, samples: ctx.samples }, settings);
    } catch (err) {
      draftError = err.message;
      log.step('AI 草稿失败', { phone: ctx.phone, level: 'warn', result: err.message });
    }
  }
  const label = chosen
    ? `建议「${chosen.name}」，置信度 ${result.confidence.toFixed(2)}，等你确认`
    : result?.invalidScript
      ? 'AI 选了列表外的话术，已作废'
      : result
        ? '没有合适的话术'
        : '只生成了草稿';
  const waiting = Boolean(chosen || draft || result?.stage);
  log.step('AI 识别意图', { phone: ctx.phone, result: `${chosen?.id || '无'}${result ? ` 置信度 ${result.confidence.toFixed(2)}` : ''} → ${waiting ? `等我确认${draft ? '（有草稿）' : ''}` : label}` });
  await addAiLog({ ...base, result: `${label}${draft ? '；已生成草稿' : ''}${draftError ? `；草稿失败：${draftError}` : ''}` });
  if (!chosen && !draft && !result?.stage) {
    await notifyNoMatch(ctx, settings, result ? `AI 也没找到合适的话术：${result.reason}` : '');
    return;
  }
  await addSuggestion({
    phone: ctx.phone,
    chatId: ctx.chatId,
    name: ctx.name,
    stage: ctx.stage,
    summary,
    scriptId: chosen?.id || '',
    scriptName: chosen?.name || '',
    text: chosen?.reply || '',
    images: chosen?.images || [],
    confidence: result?.confidence ?? null,
    reason: result?.reason || '',
    suggestedStage: result?.stage || '',
    draft,
  });
  await coop.notify(
    `ai:${ctx.phone}`,
    `${ctx.name || ctx.phone} 发来消息，AI 建议等你确认`,
    `${chosen ? `建议话术「${chosen.name}」（置信度 ${result.confidence.toFixed(2)}）` : '没有合适的话术'}${draft ? '，有 AI 草稿' : ''}。打开侧边栏「AI 建议」确认。\n${summary}`,
    { throttleMs: NOTIFY_MS },
  );
}

async function notifyNoMatch(ctx, settings, extra) {
  if (!settings.autoReplyNotifyNoMatch) return;
  await coop.notify(`nomatch:${ctx.phone}`, `${ctx.name || ctx.phone} 发来消息，需要你处理`, `没有匹配的自动回复话术${extra ? `（${extra}）` : ''}：${summarize(ctx.combined)}`, { throttleMs: NOTIFY_MS });
}

// ---------- 侧边栏操作 ----------

async function takeSuggestion(id) {
  const s = (await getAiState()).suggestions.find((x) => x.id === id);
  if (!s) throw new Error('这条建议已经处理过或过期了');
  return s;
}

function removeSuggestion(id) {
  return patchAiState((st) => ({ suggestions: st.suggestions.filter((x) => x.id !== id) }));
}

/**
 * 确认发送：use = 'script'（AI 建议的话术，文字 + 图片）或 'draft'（草稿，可以先在侧边栏改）。
 */
export async function acceptSuggestion({ id, use, text }) {
  const s = await takeSuggestion(id);
  const isDraft = use === 'draft';
  const body = isDraft ? String(text ?? s.draft ?? '').trim() : s.text;
  if (!body) throw new Error(isDraft ? '草稿是空的' : '这条建议没有话术');
  const why = await queueReply({
    phone: s.phone,
    chatId: s.chatId,
    name: s.name,
    ruleId: isDraft ? '' : s.scriptId,
    ruleLabel: isDraft ? 'AI 草稿' : s.scriptName,
    text: body,
    images: isDraft ? [] : s.images || [],
    stage: s.stage,
    manual: true,
    via: isDraft ? 'draft' : 'confirmed',
  });
  if (why) throw new Error(why);
  // 建议里还有阶段没处理：保留建议、只去掉已发的部分
  if (s.suggestedStage) await patchAiState((st) => ({ suggestions: st.suggestions.map((x) => (x.id === id ? { ...x, text: '', scriptId: '', scriptName: '', draft: '', sent: true } : x)) }));
  else await removeSuggestion(id);
  await addAiLog({ phone: last4(s.phone), name: s.name, summary: s.summary, scriptId: isDraft ? '' : s.scriptId, scriptName: isDraft ? 'AI 草稿' : s.scriptName, confidence: s.confidence, result: isDraft ? '我确认发送了草稿' : '我确认发送了建议的话术' });
  return {};
}

/** 确认修改为 AI 建议的合作阶段（可在「最近动作」里撤销）。 */
export async function acceptStage({ id }) {
  const s = await takeSuggestion(id);
  if (!s.suggestedStage) throw new Error('这条建议没有阶段');
  const record = (await ds.listAll()).find((r) => r.手机号 === s.phone);
  if (!record) throw new Error('数据表里找不到这位达人');
  const prev = { 合作阶段: record.合作阶段 ?? '' };
  const updated = await ds.updateRecord(record.id, { 合作阶段: s.suggestedStage });
  if ((updated?.skippedColumns || []).includes('合作阶段')) throw new Error('表格里没有「合作阶段」列');
  await addAction({ kind: 'stage', phone: s.phone, name: s.name || s.phone, label: `确认 AI 建议的阶段：${prev.合作阶段 || '空'} → ${s.suggestedStage}`, prev, next: { 合作阶段: s.suggestedStage } });
  log.step('确认 AI 建议的阶段', { phone: s.phone, result: s.suggestedStage });
  if (s.text || s.draft) await patchAiState((st) => ({ suggestions: st.suggestions.map((x) => (x.id === id ? { ...x, suggestedStage: '', stageDone: true } : x)) }));
  else await removeSuggestion(id);
  return {};
}

/** 忽略这条建议。 */
export async function dismissSuggestion({ id }) {
  await removeSuggestion(id);
  return {};
}
