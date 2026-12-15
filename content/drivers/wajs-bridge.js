// wa-js 桥接脚本：由后台用 chrome.scripting.executeScript（world: 'MAIN'）注入 web.whatsapp.com，
// 紧跟在 vendor/wppconnect-wa.js 之后执行。它运行在页面自己的环境里，可以访问全局对象 WPP。
// 扩展（内容脚本，隔离环境）与这里只通过 window.postMessage 通信，只接受带固定标识 TAG 的消息。
//
// 注意：这是普通脚本（不是 ES module），也不能使用 chrome.* API。
// 所用函数都已对照 @wppconnect/wa-js 4.8.5 的类型声明和 Object.keys(WPP.chat / WPP.contact) 核对过；
// 运行时仍会检查，缺少任何一个都会报告给扩展，由扩展自动切回 DOM 驱动。
(() => {
  if (window.__waOutreachBridge) return;
  window.__waOutreachBridge = true;

  const TAG = '__WA_OUTREACH_BRIDGE_V1__';
  // 读取聊天记录用 WPP.chat.getMessages（已对照 4.8.5 核对：Object.keys(WPP.chat) 里有 getMessages）
  const REQUIRED = {
    chat: ['sendTextMessage', 'getMessages', 'get', 'openChatBottom', 'setInputText'],
    contact: ['queryExists'],
    conn: ['getStreamData'],
  };
  const MSG = {
    NOT_REGISTERED: '号码未注册 WhatsApp',
    ACK_TIMEOUT: '消息一直显示「发送中」，未能确认发出',
    SEND_ERROR: 'wa-js 发送出错',
    CANCELLED: '已取消',
    MANUAL_TIMEOUT: '等待手动发送超时',
  };
  const SEND_TIMEOUT_MS = 90_000;
  const ACK_TIMEOUT_MS = 60_000;

  const post = (msg) => window.postMessage({ tag: TAG, ...msg }, window.location.origin);
  const emit = (event, data) => post({ dir: 'evt', event, data });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const WPP = () => window.WPP;

  function fail(message, { possiblySent = false, code = '' } = {}) {
    const err = new Error(message);
    err.possiblySent = possiblySent;
    err.code = code;
    return err;
  }

  // 可选函数：缺少时相应功能降级（@lid 对话查不到号码），不影响发送。
  // WPP.chat.getActiveChat：侧边栏显示当前对话的客户（已对照 4.8.5 核对：ChatStore.findFirst(e => e.active)）
  // WPP.chat.sendFileMessage：自动回复发图片（已对照 4.8.5 核对：sendFileMessage(chatId, 文件, { type: 'image', caption, mimetype, filename })，
  //   文件可以是 Blob；会先检查大小上限）。缺少时只发文字。
  // WPP.contact.get：@lid 对话查不到号码时，看联系人的 phoneNumber（已对照 4.8.5 核对：get(id) 返回 ContactStore.get(wid)）
  const OPTIONAL = { contact: ['getPnLidEntry', 'get'], chat: ['getActiveChat', 'sendFileMessage'] };
  const LOOKUP_TIMEOUT_MS = 3000;
  const within = (p) => Promise.race([Promise.resolve(p), sleep(LOOKUP_TIMEOUT_MS).then(() => null)]);

  /** 逐项检查用到的 WPP 函数：[{ name, ok, optional }]。 */
  function checkFunctions() {
    const w = WPP();
    const list = [];
    const add = (spec, optional) => {
      for (const [ns, fns] of Object.entries(spec)) {
        for (const fn of fns) list.push({ name: `WPP.${ns}.${fn}`, ok: typeof w?.[ns]?.[fn] === 'function', optional });
      }
    };
    add(REQUIRED, false);
    list.push({ name: 'WPP.on', ok: typeof w?.on === 'function', optional: false });
    add(OPTIONAL, true);
    return list;
  }

  function missingFunctions() {
    if (!WPP()) return ['WPP'];
    return checkFunctions()
      .filter((f) => !f.ok && !f.optional)
      .map((f) => f.name);
  }

  function isReady() {
    const w = WPP();
    return Boolean(w && (w.isReady || w.loader?.isReady));
  }

  function idString(x) {
    if (!x) return '';
    if (typeof x === 'string') return x;
    return x._serialized || (typeof x.toString === 'function' ? x.toString() : '');
  }

  // ---------- 就绪后订阅事件 ----------

  let subscribed = false;
  let forwardIncoming = false;
  let listenStartedAt = 0;

  // WhatsApp 的系统消息（v0.18.1）：不是对方发的，不能转给扩展当成回复。新对话打开时 WhatsApp 会插入加密提示等，
  // 它们在 chat.new_message 里不是 fromMe。已对照 4.8.5 核对：chat.new_message 来自 MsgStore 的 add（isNewMsg），
  // 类型字符串由 WhatsApp 运行时提供（bundle 里只有 MSG_TYPE.REVOKED / CALL_LOG 的引用），所以先看 msg.isNotification
  // （WhatsApp 消息模型的属性，wa-js 自己也用它判断系统消息），再按类型列表过滤。ciphertext 是还没解密的，
  // wa-js 解密后会再发一次 chat.new_message。列表和 content/drivers/common.js 的 SYSTEM_MESSAGE_TYPES 相同，改一处要同步。
  const SYSTEM_TYPES = ['e2e_notification', 'notification', 'notification_template', 'group_notification', 'gp2', 'protocol', 'ciphertext', 'call_log', 'revoked', 'broadcast_notification', 'pinned_message', 'keep_in_chat', 'reaction'];
  const msgMs = (t) => (Number(t) > 0 ? (Number(t) < 1e12 ? Number(t) * 1000 : Number(t)) : NaN);
  function isUserMessage(m) {
    if (!m || m.isNotification) return false;
    return !SYSTEM_TYPES.includes(String(m.type || '').toLowerCase());
  }
  /** 新消息事件里的：真实消息，而且不是监听开始前的历史同步（早于开始 2 分钟以上）。 */
  function isFreshUserMessage(m) {
    if (!isUserMessage(m)) return false;
    const at = msgMs(m.t);
    return !(listenStartedAt && Number.isFinite(at) && at < listenStartedAt - 120_000);
  }
  function subscribe() {
    if (subscribed || !isReady()) return;
    subscribed = true;
    const w = WPP();
    try {
      w.on('conn.stream_mode_changed', (mode) => emit('stream_mode', { mode: String(mode) }));
      const initial = w.conn.getStreamData?.()?.mode;
      if (initial) emit('stream_mode', { mode: String(initial) });
    } catch (err) {
      console.warn('[建联助手:wa-js] 监听连接状态失败', err);
    }
    try {
      // 已对照 4.8.5 核对：事件名是 WPP.on('chat.new_message')（没有 WPP.chat.on）。
      listenStartedAt = Date.now();
      w.on('chat.new_message', (msg) => {
        if (!forwardIncoming || !msg || !isFreshUserMessage(msg)) return;
        // 自己发出的（包括在手机上手动发的）：报告给扩展判断「人工接管」；对方发来的：回复识别、自动回复
        const handler = msg.id?.fromMe ? forwardOutgoingMessage : forwardIncomingMessage;
        handler(msg).catch((err) => console.warn('[建联助手:wa-js] 处理新消息失败', err));
      });
    } catch (err) {
      console.warn('[建联助手:wa-js] 监听新消息失败', err);
    }
    emit('ready', { version: w.version });
  }
  if (WPP()?.loader?.onReady) WPP().loader.onReady(subscribe);
  const readyTimer = setInterval(() => {
    if (isReady()) {
      subscribe();
      clearInterval(readyTimer);
    }
  }, 1000);

  /** 群聊、广播、状态、频道的消息不处理。 */
  function isPersonalChat(chatId) {
    return /@(c\.us|lid)$/.test(chatId);
  }

  // 这个页面里发过开场白 / 跟进 / 查过号码的：lid → 号码（resolveTarget 记下；扩展另外在 lid_map 里长期保存）
  const lidToPhone = new Map();

  /**
   * 对话 ID → { phone, via }。@c.us 直接取；@lid 对话（隐藏号码）依次试：
   * 本页面查号码时记下的 lid → WPP.contact.getPnLidEntry（WhatsApp 自己的 lid↔号码缓存）→ 联系人的 phoneNumber。
   * 都查不到返回空号码，由扩展再查 lid_map、补查、或让我手动关联。每一步最多等 3 秒。
   */
  async function phoneOf(chatId) {
    if (chatId.endsWith('@c.us')) return { phone: chatId.split('@')[0], via: 'c.us' };
    if (lidToPhone.has(chatId)) return { phone: lidToPhone.get(chatId), via: 'page' };
    const digits = (x) => idString(x).split('@')[0].replace(/\D/g, '');
    try {
      const entry = await within(WPP().contact.getPnLidEntry?.(chatId));
      const pn = digits(entry?.phoneNumber);
      if (pn) return { phone: pn, via: 'getPnLidEntry' };
    } catch {
      // 查不到就试下一种
    }
    try {
      const contact = await within(WPP().contact.get?.(chatId));
      const pn = digits(contact?.phoneNumber || contact?.attributes?.phoneNumber);
      if (pn) return { phone: pn, via: 'contact' };
    } catch {
      // 查不到就交给扩展
    }
    return { phone: '', via: '' };
  }

  async function forwardIncomingMessage(msg) {
    const chatId = idString(msg.id?.remote) || idString(msg.from);
    if (!isPersonalChat(chatId)) return;
    const type = String(msg.type || '');
    const text = String(msg.body ?? msg.caption ?? '') || (type ? `[${type}]` : '');
    const { phone, via } = await phoneOf(chatId);
    // type：消息类型（chat / image / video / ptv / document …），扩展据此识别「发来了视频」，不下载内容。
    // name：对方在 WhatsApp 里的昵称，号码查不到时让我认人用
    emit('incoming', { id: idString(msg.id), chatId, phone, via, name: String(msg.notifyName || ''), text, type, at: Date.now() });
  }

  /** 自己发出的单聊消息（插件发的和手动发的都有，由扩展按「插件刚发过的内容」区分）。 */
  async function forwardOutgoingMessage(msg) {
    const chatId = idString(msg.id?.remote) || idString(msg.to);
    if (!isPersonalChat(chatId)) return;
    const type = String(msg.type || '');
    const text = String(type === 'chat' ? msg.body ?? '' : msg.caption ?? '');
    const { phone } = await phoneOf(chatId);
    emit('outgoing', { id: idString(msg.id), chatId, phone, text, type, at: Date.now() });
  }

  // ---------- 号码 → 对话 ID ----------

  const targets = new Map(); // phone → { exists, id, ids: [所有可能的对话 ID] }

  async function resolveTarget(phone) {
    if (targets.has(phone)) return targets.get(phone);
    const fallbackId = `${phone}@c.us`;
    const res = await WPP().contact.queryExists(fallbackId);
    const target = res
      ? { exists: true, id: idString(res.wid) || fallbackId, ids: [fallbackId, idString(res.wid), idString(res.lid)].filter(Boolean) }
      : { exists: false, id: fallbackId, ids: [fallbackId] };
    targets.set(phone, target);
    // 记下 lid ↔ 号码：以后这个人从 @lid 对话发来消息时能认出号码（扩展存进 lid_map）
    const lid = idString(res?.lid);
    if (lid) lidToPhone.set(lid, phone);
    emit('lid', { phone, lid, exists: Boolean(res) });
    return target;
  }

  function findChat(target) {
    for (const id of target.ids) {
      const chat = WPP().chat.get(id);
      if (chat) return { chat, id };
    }
    return null;
  }

  async function recentMessages(target, count) {
    const found = findChat(target);
    if (!found) return { exists: false, messages: [] };
    const list = await WPP().chat.getMessages(found.id, { count });
    return {
      exists: true,
      messages: (list || []).filter(isUserMessage).map((m) => ({
        id: idString(m.id),
        fromMe: Boolean(m.id?.fromMe),
        body: String(m.body ?? m.caption ?? ''),
        ack: Number(m.ack ?? 0),
        type: String(m.type || ''),
        at: msgMs(m.t),
      })),
    };
  }

  // ---------- 方法 ----------

  const waits = new Map(); // 请求 id → { cancelled }

  const methods = {
    status() {
      const w = WPP();
      let streamMode = '';
      try {
        streamMode = String(w?.conn?.getStreamData?.()?.mode ?? '');
      } catch {
        streamMode = '';
      }
      return {
        loaded: Boolean(w),
        ready: isReady(),
        version: w?.version ?? '',
        supportedWhatsappWeb: w?.supportedWhatsappWeb ?? '',
        missing: missingFunctions(),
        functions: checkFunctions(),
        streamMode,
        chatKeys: w ? Object.keys(w.chat || {}).length : 0,
        contactKeys: w ? Object.keys(w.contact || {}).length : 0,
      };
    },

    async checkNumber({ phone }) {
      targets.delete(phone);
      const target = await resolveTarget(phone);
      return target.exists ? 'registered' : 'not_registered';
    },

    async sendText({ phone, text, chatId }) {
      // chatId：回复时直接用收到消息的对话 ID（@lid 对话没有号码也能回复）。
      const target = chatId ? { exists: true, id: chatId, ids: [chatId] } : await resolveTarget(phone);
      if (!target.exists) throw fail(MSG.NOT_REGISTERED, { code: 'NOT_REGISTERED' });
      let result;
      try {
        // linkPreview: false —— 不把链接发给第三方预览服务器；waitForAck：等到「已发出」(ack ≥ 1)。
        const sending = WPP().chat.sendTextMessage(target.id, text, { linkPreview: false, markIsRead: false, waitForAck: true });
        result = await Promise.race([
          sending,
          sleep(SEND_TIMEOUT_MS).then(() => {
            throw fail(MSG.ACK_TIMEOUT, { possiblySent: true });
          }),
        ]);
      } catch (err) {
        if (err.possiblySent) throw err;
        // 调用已经发起，无法确定是否发出：交给扩展先核对聊天记录。
        throw fail(`${MSG.SEND_ERROR}：${err?.message || err}`, { possiblySent: true });
      }
      if (!result || !(Number(result.ack) >= 1)) throw fail(MSG.ACK_TIMEOUT, { possiblySent: true });
      return { id: idString(result.id), ack: Number(result.ack), text };
    },

    /** 发送一张图片（base64 + 类型），等到「已发出」。 */
    async sendImage({ phone, chatId, base64, mimetype, filename, caption }) {
      if (typeof WPP().chat.sendFileMessage !== 'function') throw fail('当前 wa-js 版本没有发送图片的函数', { code: 'NO_IMAGE_API' });
      const target = chatId ? { exists: true, id: chatId, ids: [chatId] } : await resolveTarget(phone);
      if (!target.exists) throw fail(MSG.NOT_REGISTERED, { code: 'NOT_REGISTERED' });
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const file = new Blob([bytes], { type: mimetype });
      let result;
      try {
        const sending = WPP().chat.sendFileMessage(target.id, file, { type: 'image', mimetype, filename, caption: caption || undefined, markIsRead: false, waitForAck: true });
        result = await Promise.race([
          sending,
          sleep(SEND_TIMEOUT_MS).then(() => {
            throw fail(MSG.ACK_TIMEOUT, { possiblySent: true });
          }),
        ]);
      } catch (err) {
        if (err.possiblySent) throw err;
        const tooLarge = err?.code === 'file_too_large' || /file_too_large/.test(String(err?.message || err));
        throw fail(`发送图片出错：${err?.message || err}`, { possiblySent: !tooLarge });
      }
      if (!result || !(Number(result.ack) >= 1)) throw fail(MSG.ACK_TIMEOUT, { possiblySent: true });
      return { id: idString(result.id), ack: Number(result.ack) };
    },

    /** 最近 limit 条消息（从旧到新）：{ fromMe, at（毫秒）, type, text }。图片等的 body 是缩略图，只取 caption。 */
    async messages({ phone, chatId, limit = 20 }) {
      const target = chatId ? { exists: true, id: chatId, ids: [chatId] } : await resolveTarget(phone);
      if (!target.exists) throw fail(MSG.NOT_REGISTERED, { code: 'NOT_REGISTERED' });
      const found = findChat(target);
      if (!found) return { chatExists: false, messages: [] };
      const list = await WPP().chat.getMessages(found.id, { count: Math.min(Math.max(1, limit), 200) });
      const toMs = msgMs;
      const messages = (list || []).filter(isUserMessage).map((m) => {
        const type = String(m.type || '');
        return {
          fromMe: Boolean(m.id?.fromMe),
          at: toMs(m.t),
          type,
          text: String(type === 'chat' ? m.body ?? '' : m.caption ?? '').slice(0, 2000),
        };
      });
      messages.sort((a, b) => (a.at || 0) - (b.at || 0));
      return { chatExists: true, messages };
    },

    /** 当前打开的单聊：{ phone, name, chatId }；没有打开或是群聊时 phone 为空。 */
    async activeChat() {
      const chat = WPP().chat.getActiveChat?.();
      const chatId = idString(chat?.id);
      if (!chat || !isPersonalChat(chatId)) return { phone: '', name: '', chatId };
      const name = String(chat.contact?.name || chat.contact?.pushname || chat.formattedTitle || chat.name || '');
      const { phone } = await phoneOf(chatId); // phoneOf 返回 { phone, via }
      return { phone, name, chatId };
    },

    async recentOutgoing({ phone, count = 50 }) {
      const target = await resolveTarget(phone);
      const { exists, messages } = await recentMessages(target, count);
      const mine = messages.filter((m) => m.fromMe);
      // images：我发出的图片的时间（只有图片的话术核对是否已发出用，v0.18.1）
      return { registered: target.exists, chatExists: exists, bodies: mine.filter((m) => m.type !== 'image').map((m) => m.body), images: mine.filter((m) => m.type === 'image').map((m) => m.at) };
    },

    async openAndFill({ phone, text }) {
      const target = await resolveTarget(phone);
      if (!target.exists) throw fail(MSG.NOT_REGISTERED, { code: 'NOT_REGISTERED' });
      await WPP().chat.openChatBottom(target.id);
      await WPP().chat.setInputText(text, target.id);
      return true;
    },

    /** 打开这个号码的对话（「待我审核」点一条跳过去），不填内容、不发送。 */
    async openChat({ phone }) {
      const target = await resolveTarget(phone);
      if (!target.exists) throw fail(MSG.NOT_REGISTERED, { code: 'NOT_REGISTERED' });
      await WPP().chat.openChatBottom(target.id);
      return true;
    },

    /** 人工模式：等用户在这个对话里发出一条新消息，并等到「已发出」。 */
    async waitOutgoing({ phone, timeoutMs = 30 * 60_000 }, reqId) {
      const deadline = Date.now() + timeoutMs;
      const state = { cancelled: false };
      waits.set(reqId, state);
      try {
        const target = await resolveTarget(phone);
        const baseline = new Set((await recentMessages(target, 30)).messages.filter((m) => m.fromMe).map((m) => m.id));
        let seenAt = 0;
        for (;;) {
          if (state.cancelled) throw fail(MSG.CANCELLED, { code: 'CANCELLED' });
          if (Date.now() >= deadline) throw fail(MSG.MANUAL_TIMEOUT, { code: 'MANUAL_TIMEOUT' });
          const { messages } = await recentMessages(target, 10);
          const fresh = messages.filter((m) => m.fromMe && !baseline.has(m.id));
          if (fresh.length) {
            const msg = fresh[fresh.length - 1];
            if (msg.ack >= 1) return { id: msg.id, text: msg.body };
            seenAt ||= Date.now();
            if (Date.now() - seenAt > ACK_TIMEOUT_MS) throw fail(MSG.ACK_TIMEOUT, { possiblySent: true });
          }
          await sleep(1500);
        }
      } finally {
        waits.delete(reqId);
      }
    },

    cancel({ reqId }) {
      const w = waits.get(reqId);
      if (w) w.cancelled = true;
      return true;
    },

    /** 补查 lid：对这些号码查一次（已查过的用缓存），返回 [{ phone, lid }]（没有 lid 的 lid 为空）。每个之间停 1 秒。 */
    async resolveLids({ phones = [] }) {
      const out = [];
      for (const phone of phones.slice(0, 30)) {
        if (!/^\d{6,15}$/.test(String(phone))) continue;
        const known = targets.has(phone);
        try {
          const target = await resolveTarget(String(phone));
          out.push({ phone, lid: target.ids.find((id) => id.endsWith('@lid')) || '' });
        } catch {
          out.push({ phone, lid: '' });
        }
        if (!known) await sleep(1000);
      }
      return out;
    },

    subscribeIncoming() {
      forwardIncoming = true;
      subscribe();
      return true;
    },
  };

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.tag !== TAG || msg.dir !== 'req') return;
    const fn = methods[msg.method];
    if (!fn) {
      post({ dir: 'res', id: msg.id, ok: false, error: { message: `未知方法：${msg.method}` } });
      return;
    }
    try {
      const result = await fn(msg.params || {}, msg.id);
      post({ dir: 'res', id: msg.id, ok: true, result });
    } catch (err) {
      post({
        dir: 'res',
        id: msg.id,
        ok: false,
        error: { message: err?.message || String(err), possiblySent: Boolean(err?.possiblySent), code: err?.code || '' },
      });
    }
  });
})();
