# CLAUDE.md — WhatsApp 建联助手

本文件是项目的固定说明，每个开发阶段都必须遵守。

## 项目概述

- 名称：WhatsApp 建联助手（Chrome 扩展，Manifest V3）
- 用途：从数据表读取客户号码，在 WhatsApp Web（https://web.whatsapp.com）上逐个打开对话、发送开场白，并把结果写回数据表。
- 数据源：第一版使用插件内置的本地数据表（`chrome.storage.local`）。以后会接入飞书电子表格，因此现在就通过统一的数据源接口读写。

## 技术约束

1. **运行方式**：Manifest V3，原生 JavaScript（ES modules），不使用任何打包工具；以「加载已解压的扩展程序」的方式运行。
2. **权限最小化**：
   - `permissions`：只有 `storage`、`unlimitedStorage`、`alarms`、`tabs`、`sidePanel`、`scripting`（阶段 4 加入，用于把 wa-js 注入页面）、`notifications`（v0.11.0 加入：自动回复没匹配到话术、达人发来视频待审核、停留提醒次数用完时弹桌面通知）。
   - `host_permissions`：`https://web.whatsapp.com/*` 和 `https://open.feishu.cn/*`（阶段 7 加入，飞书数据源）。
   - `optional_host_permissions`：`https://*/*`、`http://localhost/*`、`http://127.0.0.1/*`（v0.12.0 加入，AI 接口地址由用户自己填）。只在设置页保存 AI 设置时用 `chrome.permissions.request` 申请用户填写的那一个 origin（必须在点击事件里、第一个 await 之前发起），换地址时收回旧的；不开 AI 不申请。
   - 不得擅自新增权限；确需新增时先说明理由。
3. **统一数据源接口**：所有数据读写必须经过 `datasource/index.js`，接口固定为：
   - `listAll()`
   - `listPending()`
   - `addRecords(rows)`
   - `updateRecord(id, fields)`
   - `deleteRecords(ids)`

   业务代码（background、data、sidepanel、content 等）不能直接访问存储中的数据表。已有 `datasource/local.js`（本地）和 `datasource/feishu-sheet.js`（飞书电子表格），在 `index.js` 的 `IMPLEMENTATIONS` 里登记。
   - 列名和状态常量在 `datasource/schema.js`，通过 `index.js` 再导出（`COLUMNS`、`STATUS`、`STATUS_LIST`）。
   - 辅助接口 `onChange(callback)`：数据变化时回调，用于界面自动刷新；不支持推送的数据源用轮询实现。
   - 记录结构：`{ id, createdAt, ...27 个固定列 }`，列值一律是字符串；手机号存清洗后的纯数字。
4. **选择器集中管理**：WhatsApp 页面元素的定位只写在 `content/selectors.js` 一个文件里。
   - 优先使用 `aria-label`、`data-testid`、`role`、`contenteditable` 等属性，不依赖混淆过的 class 名。
   - 每个元素准备 2~3 个备选选择器，按顺序尝试。
   - 其他文件只通过 `query(key)` / `queryAll(key)` 使用，不写 CSS 选择器；改版后用侧边栏「检查页面元素」（`checkSelectors()`）确认。
   - 内容脚本不能静态 import：`content/content.js` 是普通脚本，用动态 `import(chrome.runtime.getURL(...))` 加载 `selectors.js` 和 `drivers/` 下的模块，这些文件登记在 manifest 的 `web_accessible_resources`。它们引用的新模块也要加进去（`wajs-bridge.js` 和 `vendor/wppconnect-wa.js` 由后台注入，不需要登记）。
   - `drivers/common.js` 顶层不能访问 DOM（后台也会引用其中的 `buildSendUrl`、`REASON`、`DRIVER`）。
5. **状态可恢复**：所有运行状态（队列、当前进度、今日已发数量）都存放在 `chrome.storage.local`；service worker 被回收或页面重新加载后能恢复继续。不要把关键状态只放在内存变量里。
   - 运行状态在 `run_state` 键，由 `background/queue.js` 独占维护，其他页面通过消息（`run:getState` / `run:start` / `run:resume` / `run:skip` / `run:stop` / `run:clearBlock` / `run:dismissNotice`）读取和操作。
   - 队列操作用 `withLock('wa-outreach:queue', …)` 串行；内容脚本回报（`content:ready` / `content:checked` / `content:opened` / `content:sent` / `content:failed`）都带 `recordId`（另有与任务无关的 `content:injectWajs` / `content:streamMode` / `content:driverInitFailed`），与当前任务不符的回报直接忽略。
   - 打开对话会刷新 WhatsApp 页面：先存好任务状态再跳转，页面加载后 content.js 发 `content:ready` 接着执行。
6. **串行写入**：数据写入必须串行执行，避免并发写入互相覆盖。统一使用 `shared/storage.js` 的 `set()` / `update()`，它们通过 Web Locks（`navigator.locks`）在所有扩展页面和 service worker 之间串行；不要在 `update()` 的回调里再调用 `set()` / `update()`（会死锁）。
7. **界面语言**：所有界面文字、提示、错误信息一律使用中文。
8. **发送模式**：人工确认（默认）/ 批次半自动 / 全自动，存在设置 `sendMode`。切到全自动必须经过封号风险确认弹窗（勾选后才能开启）。
9. **绝不重复发送**：任何「可能已经发出」的情况（页面在等回车或自动发送确认中刷新、点击后没确认到、停止或浏览器重启时记录仍是「发送中」）都先进入 `checking` 阶段核对聊天记录，已有就标「已发送」，没有才重新发送。点击发送之前先把 `stage: 'sending'` 写入 storage。找不到发送按钮时不得改用回车等其他方式。
10. **节奏与安全阀**：下一条用 `chrome.alarms`（`background/scheduler.js`）安排，不用长时间 `setTimeout`。间隔加 ±20% 抖动；每日上限、单次会话上限、允许时间段、连续失败 3 次暂停、同号码已发送自动跳过。可恢复的失败（页面超时、填不进内容、找不到发送按钮）重试 1 次，「号码未注册」不重试。
11. **发送驱动**：发送逻辑通过驱动接口（`content/drivers/common.js` 里的说明：`isReady()`、`checkNumber(phone)`、`sendText(phone, text)`、`onIncomingMessage(callback)`）实现，有两种：
    - `dom-driver.js`（默认）：页面元素方式；
    - `wajs-driver.js`（试验）：WPPConnect/WA-JS。后台用 `chrome.scripting.executeScript`（`world: 'MAIN'`）注入 `vendor/wppconnect-wa.js` 和 `content/drivers/wajs-bridge.js`，两边只用 `window.postMessage` 通信，只接受带固定标识 `__WA_OUTREACH_BRIDGE_V1__` 的消息。注入前必须写入 `WPPConfig`（`background/injector.js`）关闭 Google Analytics 和第三方链接预览服务器，发送时 `linkPreview: false`。
    - 用到的 WPP 函数必须先对照 vendor 里那个版本核对（类型声明或 `Object.keys(WPP.chat)` 等），并加进 `wajs-bridge.js` 的 `REQUIRED` 列表；缺少时自动切回 DOM。
    - wa-js 初始化失败或连续出错 3 次自动切回 DOM 并提示（`run_state.driverNotice`）。
    - 选用 wa-js 时监听 `conn.stream_mode_changed`：出现 `TOS_BLOCK` / `SMB_TOS_BLOCK` 立即停止所有发送，记录 `run_state.blocked`，用户解除前不能开始。以后的自动回复等功能也必须检查 `blocked`。
    - 队列、节奏、回写逻辑与驱动无关；任务带 `driver` 字段（开始时按设置决定）。
12. **回复识别与自动回复**（`background/autoreply.js`，话术匹配在 `shared/replies.js`）：
    - 新消息来自驱动的 `onIncomingMessage`（wa-js：`WPP.on('chat.new_message')`，所有对话；DOM：MutationObserver，只有当前打开的对话，另报告聊天列表未读数）。只处理对方发来的单聊消息，忽略自己发的、群聊、广播、状态、频道。
    - 回复识别不受开关影响：数据表里这个号码的记录改「已回复」并写「最后回复时间」（「发送中」的只写时间）。
    - 自动回复总开关在侧边栏最上方，默认关闭；状态在 `autoreply_state` 键。同一客户同一规则只回复一次（排队时先占位）；回复前随机等 20~60 秒（alarms）；每小时上限；默认只回复数据表里的号码；`run_state.blocked` 时不回复并清空待回复。
    - DOM 驱动只能回复当前打开且属于该客户的对话，且要在队列锁内、队列没有当前任务时发送；输入框里有草稿时不发。
13. **日志与错误**（`shared/logger.js`）：
    - 关键步骤用 `log.step(动作, { phone, result })` 记录；`info/warn/error` 同时持久化（`logs` 键，最近 2000 条），可在侧边栏导出 txt。
    - 号码只保留后四位，文字里的长数字串自动打码；**不记录消息正文、开场白、话术内容和任何凭证**。
    - 每个扩展页面和 service worker 都调用 `installGlobalErrorHandlers(模块名)`；error 级别写入 `last_alert`，侧边栏醒目提示。不能静默吞掉错误，`catch` 里要么处理、要么记日志。
    - 内容脚本不能直接写存储，用消息 `log:add` 交给后台写入。
14. **所有等待都要有超时**：循环等待要有截止时间；跨页面消息用 `withTimeout`（`content/drivers/common.js`）；`withLock` 等锁超过 3 分钟抛错；人工确认等用户按回车最多 30 分钟（超时停止，记录保持「发送中」待核对）。
15. **飞书电子表格数据源**（`datasource/feishu-sheet.js`）：
    - 所有飞书请求只在后台发出；扩展页面里调用时用消息 `ds:feishu` 转给后台。接口地址和参数以飞书开放平台文档为准（文件开头列出了已核对的接口）。
    - 凭证（App ID / App Secret）只存在 `chrome.storage.local` 的设置里；令牌存在 `feishu_token`（含过期时间），剩余不到 30 分钟自动重新获取，令牌无效时重新获取并重试一次。凭证和令牌**绝不写日志**。
    - 表头按列名定位，不写死列号；记录 id 是「行号:手机号」。写入前核对该行手机号，不符就按手机号重新定位，找不到或多行同号时拒绝写入，绝不写错行。
    - 写入用锁 `wa-outreach:feishu-write` 串行，可重试的错误重试 3 次；追加前按手机号去重，保证重试不会重复追加。
    - 支持 `/sheets/` 和 `/wiki/` 两种链接；`/wiki/` 链接的 token 是知识库节点 token，先用 `GET /open-apis/wiki/v2/spaces/get_node` 换成 `obj_token`（缓存在 `feishu_wiki`），需要应用开通 `wiki:node:read` 或 `wiki:wiki:readonly`。
    - 插件里不删除飞书表格的行。错误一律转成中文提示（`describeApiError` / `describeTokenError`）。

16. **自动跟进（多轮建联）**（规则在 `shared/followup.js`，调度在 `background/queue.js` 的 `followup_check` 阶段）：
    - 第 1 轮是初次打招呼，第 2~N 轮是跟进；每轮发出后写「跟进轮次」「上次发送时间」「下次跟进时间」，状态「待跟进」；最后一轮发完「已结束-无回复」；总轮数为 1 时保持原来的「已建联·等待回复」。
    - **发送跟进前必须实时读取聊天记录**（驱动的 `hasReplySince`）：已回复 → 改状态、不发送；读取失败 → 推迟 1 小时、不发送。任何新代码都不得绕过这一步，宁可少发。
    - 拒绝词命中 → 「已拒绝」+ 黑名单（`shared/blacklist.js`）；黑名单号码在发送、跟进、自动回复、导入时一律跳过。
    - 同一客户不收重复话术（`followup_history` 记录发过的内容）。会话上限只限新建联；每日上限、时间段、间隔对跟进同样生效。
    - 驱动新增 `getRecentMessages(phone, limit)`、`hasReplySince(phone, since, { lastSentTexts })`；系统消息（加密提示等）不算回复。DOM 驱动读不到准确日期，按「上次发出的消息之后有没有对方消息」判断，判断不了就报错。
    - 飞书表格缺少跟进列时，`updateRecord` 返回 `skippedColumns`，队列据此不安排跟进。
17. **发送日志、意向标签、报表**（`shared/events.js`）：
    - 事件按天存在 `events:YYYY-MM-DD`（另有 `events_days` 索引、`contacted_phones` 首次联系时间），保留天数是设置 `eventRetentionDays`（默认 180），后台每天清理。`logEvent` 不抛错，绝不影响发送；**不记录消息正文**。
    - 发送事件由 `queue.js` 的 `markSent` 写（含轮次、话术 ID、驱动）；收到回复由 `autoreply.js` 和跟进前确认写（同号码同一天只记一次，带 `contacted`：插件是否联系过）。
    - 状态 / 意向 / 阶段变化由 `datasource/index.js` 的 `updateRecord` 统一写（数据源返回 `previous`），**业务代码不要自己再写这类事件**。阶段改成已成交 / 已流失时，这里同时清空下次跟进时间、「待跟进」改「已建联·等待回复」；队列另用 `isFollowUpStopped()` 兜底。
    - 话术 ID：设置里 `openers` / `followUpGroups`（`{ id, text }`）+ `templateSeq`，ID 只增不减；`templates` / `followUpTemplates` 文字由它们拼接，两者一起保存（`libraryToSettings`）。发送时按发出的文字用 `findTemplateId` 反查。
    - 报表口径见 `buildReport` 的注释；改口径要同步 README 和侧边栏说明。
    - 意向 / 阶段的选项可自定义（设置 `intentOptions` / `stageOptions` / `stopStages` / `highIntent` / `dealStage`），一律通过 `tagOptions(settings)` 读取，`isFollowUpStopped(record, settings)` 要传设置；**不要再写死「高」「已成交」「已流失」**。
    - 话术效果统计 `templateStats`：回复算在回复之前最后一条发送的话术上，同一客户对同一条话术只算一次，按「话术 ID + 轮次」分开；少于 `MIN_SAMPLE`（30）次标「样本太少」。停用的话术 `{ disabled: true }` 留在列表里但不拼进 `templates` / `followUpTemplates`，所以发送逻辑不用改；侧边栏的 `greetingIndex` 是「启用的开场白」里的序号，设置页保存时按 ID 换算。**不做自动调权重**。
18. **话术库、品牌、达人合作**（v0.10.0）：
    - 话术库在 `script_library` 键，读写只用 `shared/scripts.js`（`getLibrary` / `updateLibrary`，ID 用 `nextScriptId`，只增不减）。设置里的 `templates` / `followUpTemplates` / `replyRules` / `openers` 等**只用于迁移**，不要再读；第一次运行由后台 `ensureScriptLibrary` 迁移（保留原 ID，`greetingIndex` 换成 `greetingId`）。
    - 选话术一律用 `chooseOpener` / `followUpCandidates` + `chooseFollowUp` / `autoReplyRules`：按记录的「合作品牌」「合作阶段」筛选，用 `renderScript` 替换变量；用了品牌变量却没有品牌配置时返回 error，**不得发送缺字的消息**。任务带 `templateId`。
    - 图片在 IndexedDB（`shared/idb.js` / `shared/images.js`），话术和品牌只存图片 id；超过 1MB 压成 JPG、长边 ≤ 1600；删除后用 `deleteUnusedImages(usedImageIds(...))` 清理。自动回复会在文字之后发图片（只有 wa-js 驱动，见第 19 条）；开场白、跟进、回复后跟进、停留提醒目前只发文字。
    - 合作阶段可自定义（设置 `coopStages` / `coopEndStages` / `coopStopStages` / `coopRefusedStage` / `coopFirstStage`），一律通过 `coopOptions(settings)` 读取，**不要写死阶段名**。规则在 `datasource/index.js` 的 `updateRecord`：停止跟进的阶段清空下次跟进时间、「待跟进」改「已建联·等待回复」；等同已拒绝的阶段 = 已拒绝 + 黑名单；`isFollowUpStopped(record, settings)` 也认这些。第一次发出后空的合作阶段记为 `first`。
    - 示例话术在 `scripts/samples/creator-gifting.md`，AI 整理提示词在 `scripts/ai-prompt.js`。插件面向的是合规的达人寄样合作：不写要求评价、按评价付款、先买后退款、规避平台检测的功能或话术。
    - 收件地址只用 `shared/address.js`：AES-GCM 加密存在 IndexedDB（密钥不可导出），按手机号存；数据表只写「城市, 国家」。**完整地址不得写进数据表、飞书、CSV、日志**。
    - 文档导入在 `scripts/docimport.js`（.docx 用 vendor 的 mammoth，在扩展页面的 CSP 下运行，不联网）；.zip 读写用 `shared/zip.js`（浏览器自带的 CompressionStream，不加第三方库）。
19. **按阶段自动回复、自动推进、人工接管、停留提醒**（v0.11.0）：
    - 自动回复在 `background/autoreply.js`：合并 2 分钟内的消息，只在 `autoReplyRules`（适用品牌 / 当前合作阶段）里匹配，`matchRule` 取关键词最长的；同一达人同一话术一次；每人每天、全局每小时有上限；文字之后按顺序发图片（驱动 `sendImage`，wa-js 用已核对的 `WPP.chat.sendFileMessage`，DOM 不支持）。每次写 `EVENT.AUTO_REPLY`。
    - 自动推进、视频审核、人工接管、桌面通知在 `background/coop.js`；识别规则在 `shared/coop-detect.js`（纯函数，有自测）；状态在 `shared/coop-state.js`（`coop_state` 键）。**自动推进只做有把握的三种情况**，每次都要 `addAction`（带 prev，可撤销）。
    - 人工接管：驱动的 `onOutgoingMessage` 报告自己发出的消息；插件发消息前必须 `notePluginSend`（队列在 `beginTask` 里、自动回复在发送前），对不上的才算手动回复。DOM 驱动只把对话最下面新出现的消息当新消息（切换对话、翻历史不算）。
    - 停留提醒在 `queue.js` 的 `dueNudges`：任务 kind 'nudge'，发送期间状态临时「发送中」、发完恢复 `prevStatus`，复用核对 / 不重复发送的流程；计时从进入阶段、上次提醒、对方上次发消息三者最晚的开始。阶段变化时 `datasource/index.js` 调 `noteStageChange`。
    - 角色阶段（interested / shipped / received / video / done）一律从 `coopOptions(settings)` 取，不写死阶段名。

20. **AI 助手**（v0.12.0，默认关闭）：
    - 公共部分（配置、Key 读写、用量、AI 判断记录、提示词、结果校验）在 `shared/ai.js`，不联网；**所有 AI 请求只在后台发出**（`background/ai.js`），页面通过消息 `ai:test` / `ai:organize` / `ai:accept` / `ai:acceptStage` / `ai:dismiss` 调用。没有用官方 SDK：插件不打包，SDK 依赖其他 npm 包，不能按原样在 service worker 加载；两种服务商都用 `fetch`（Anthropic 用流式 SSE）。
    - API Key 只存在 `ai_api_key` 键（不放进设置），只放进请求头；**不写日志、不放进错误信息、不导出**。错误一律转成中文（`httpError`）。
    - 每次请求先 `reserveCall`（每日上限 `aiDailyLimit`），有超时；Anthropic 新模型用结构化输出（`output_config.format`）限定话术编号和阶段只能从列表里选，返回后再用 `validateIntent` 校验一次。
    - 意图识别在 `background/ai-intent.js`（`autoreply.js` 在锁外调用 `aiFallback`）：只在关键词没命中时调用；只发最近几条消息、当前阶段、可选阶段、话术的编号 / 名称 / 意图描述 / 关键词，**不发手机号、地址和数据表其他列**；AI **只能选话术，不能写回复**；置信度 ≥ 门槛才走正常自动回复流程（`queueReply`，同样的等待、上限、人工接管检查）；否则只存建议（`ai_state.suggestions`）并通知。**建议阶段、草稿都必须由我在侧边栏确认**（`manual: true` 的待发回复），绝不自动改阶段、绝不自动发草稿。AI 失败 / 超时 = 没匹配。每次判断都 `addAiLog`（号码后四位、消息摘要 60 字），运行日志只记话术编号和置信度。
    - 文档整理在 `scripts/ai-import.js`（纯函数，有自测）：正文必须能在原文里原样找到，导入的正文取原文；对不上的默认跳过；图片按位置分给最近的话术；结果只进导入预览。
21. **回复后跟进、自定义用途**（v0.13.0）：
    - 回复后跟进：设置 `replyFollowUpRounds`（0 = 关闭，最多 4）/ `replyFollowUpWaits` / `replyFollowUpReuse`。到期计算是 `shared/followup.js` 的 `replyFollowDue`（纯函数，有自测）：达人回复过、我最后一条消息比达人的新才算；达人最后一条消息的时间（anchor）变了次数清零。状态在 `coop_state.lastOut`（`noteOutgoing`：页面报告的所有自己发出的消息 + 队列 / 自动回复发出时）和 `coop_state.replyFollow`。
    - 调度在 `queue.js` 的 `dueReplyFollows`：任务 kind 'replyfollow'，**同样先进 `followup_check` 实时读聊天记录**（wa-js 按 `since` = 我最后一条消息的时间；DOM 用 `anyMine`：我发的最后一条消息之后有没有对方消息），对方发过消息 → 不发、记 `seenIncomingAt`、通知我；读取失败 → 推迟 1 小时。发送期间状态临时「发送中」、发完恢复 `prevStatus`，写 `EVENT.REPLY_FOLLOW`。人工跟进中、黑名单、停止跟进的阶段、设置了停留提醒的阶段、「暂停所有跟进」时不发。话术用 `chooseReplyFollow`：「回复后第 N 次跟进」优先，没有就沿用「第 N+1 轮跟进」，同一达人不重复。
    - 自定义用途：设置 `customPurposes`（名称列表），话术的 purpose 是 `custom:名称`（`isCustomPurpose` / `customPurposeKey`），**插件不会自动发送**；用途下拉框一律用 `purposeOptions(settings, items)`，`purposeKey` / `fromPurposeKey` 在 `shared/scripts.js`。文档导入、AI 整理把自定义用途名称传进去（`parsePurpose(text, customs)`、`docSchema(stages, customs)`）。

22. **导出到桌面端**（v0.13.1，插件已停止开发，这是最后一次更新）：格式和 FORMAT.md 在 `shared/desktop-export.js`（`buildExport` 纯函数，有自测），设置页按钮在 `options/desktop-export.js`。只读不改；**不导出收件地址、API Key、飞书凭证**；改了导出字段要同步 FORMAT.md 并把 `EXPORT_FORMAT_VERSION` 加 1。

## 数据表列名与状态

列名固定（不得更改、不得改用英文键名对外展示）。表头**只必须有「手机号」「状态」**，其他列可选，没有的列不读不写（`REQUIRED_COLUMNS`）：

| 列名 | 说明 |
|---|---|
| 手机号 | 客户号码 |
| 客户名 | |
| 公司 | |
| 国家 | |
| 话术模板 | 开场白模板 |
| 状态 | 见下面的状态说明 |
| 意向 | 默认高 / 中 / 低 / 未判断（空 = 未判断），选项可在设置里自定义 |
| 阶段 | 默认已回复 / 已报价 / 已寄样 / 已成交 / 已流失，可为空，选项可在设置里自定义 |
| 发送时间 | |
| 已发内容 | 实际发送出去的文本 |
| 失败原因 | |
| 最后回复时间 | |
| 跟进轮次 | 已发到第几轮（第 1 轮是初次打招呼） |
| 上次发送时间 | 最近一轮发出的时间 |
| 下次跟进时间 | 空表示不再跟进 |
| 最后客户消息 | 截断到 200 字，不另存聊天记录 |
| 合作品牌 | 品牌名，对应设置 `brands` |
| TK 账号 | |
| 粉丝数 | 手填 |
| 合作阶段 | 已建联 → 有意向 → 已确认 → 待寄样 → 已寄样 → 已收货 → 视频已发布 → 已完成；结束：不感兴趣、不符合要求 |
| 款式/颜色 | |
| 收件地址 | 只写「城市, 国家」，完整地址加密在本机 |
| 物流单号 | |
| 视频链接 | |
| 视频审核结果 | 通过 / 需修改 / 不通过 或自定义 |
| 人工跟进 | 「人工跟进中（至 …）」，清空即恢复自动回复 |
| 备注 | |

状态（`datasource/schema.js` 的 `STATUS`，本地数据表和飞书表格一致）：

| 状态 | 含义 | 谁来改 |
|---|---|---|
| 未建联 | 还没联系。点「开始」后按顺序处理。**状态为空也算未建联。** | 导入时默认 |
| 发送中 | 正在处理；或上次中断、还不确定是否已发出（下次开始时会先核对）。 | 插件 |
| 已建联·等待回复 | 打招呼语已确认发出，等客户回复。 | 插件 |
| 主动联系·等待Amazon主页 | 客户回复了。 | 插件（收到回复时） |
| 号码未注册 | 这个号码没有开通 WhatsApp。 | 插件 |
| 发送失败 | 号码格式不对、多次超时、发出后无法确认等，原因见「失败原因」。 | 插件 |
| 跳过 | 手动跳过，或同一号码已经建联过 / 在黑名单里而自动跳过。 | 插件 / 你 |
| 待跟进 | 已发过，到「下次跟进时间」没回复就发下一轮；手动改成它可重新进入跟进。 | 插件 / 你 |
| 已结束-无回复 | 所有轮次发完仍没回复。 | 插件 / 你 |
| 已拒绝 | 客户回复了拒绝词，已进黑名单。 | 插件 |
| **其他任意文字** | 你根据聊天内容自己判断的进度，例如「已拿到主页」「已报价」。插件原样保留：**不会发送，也不会被改动**；同号码的其他「未建联」记录会自动跳过。 | 你 |

- 中间的点写成「·」「・」「•」或不写都能识别；旧版本的状态名（待发送、已发送、已回复、失败）会自动换成上面的写法。
- 收到客户回复时，只有「未建联 / 已建联·等待回复 / 发送失败 / 跳过」会改成「主动联系·等待Amazon主页」；你填的自定义状态不会被覆盖（只更新「最后回复时间」）。
- 状态一律经过 `normalizeStatus()`；判断「是否已建联」用 `isContacted()`；收到回复可改的状态是 `REPLY_UPDATABLE`。不要在其他地方写死状态文字。

## 目录结构

```
manifest.json
icons/        扩展图标（16 / 32 / 48 / 128，桌面通知也用）
background/   service-worker.js, queue.js, scheduler.js, injector.js（注入 wa-js）, autoreply.js（回复识别与自动回复）, coop.js（自动推进、视频审核、人工接管、桌面通知）, ai.js（AI 请求）, ai-intent.js（AI 识别达人意图、建议确认）
datasource/   index.js, schema.js, local.js, feishu-sheet.js（飞书电子表格）
data/         data.html, data.js, data.css（数据表页面）
content/      selectors.js, content.js
content/drivers/  common.js（接口说明与公共部分）, dom-driver.js, wajs-driver.js, wajs-bridge.js（MAIN world）
sidepanel/    sidepanel.html, sidepanel.js, sidepanel.css, report.js（报表页）, contact.js（当前对话卡片）, actions.js（待审核视频、最近动作）, ai.js（AI 建议）
scripts/      scripts.html, scripts.js, scripts.css（话术管理页）, docimport.js（文档导入）, docx-template.js（生成话术模板）, ai-prompt.js（AI 整理提示词）, ai-import.js（用 AI 整理文档：核对正文、分配图片）, samples/（示例话术）
options/      options.html, options.js, ai-settings.js（AI 助手设置）, desktop-export.js（导出到桌面端）
shared/       ai.js（AI 配置、用量、提示词、结果校验）, coop-detect.js（识别视频链接、TK 账号、关键词）, coop-state.js（人工接管、最近动作、停留时间）, phone.js, template.js, csv.js, storage.js, logger.js, replies.js（话术匹配）, followup.js（跟进规则）, blacklist.js（黑名单）, events.js（发送日志与报表统计）, scripts.js（话术库与品牌）, images.js（图片）, idb.js（IndexedDB）, address.js（加密收件地址）, zip.js（.zip 读写）, desktop-export.js（导出到桌面端的格式）
vendor/       第三方库（随插件打包，见 vendor/README.md 和 THIRD_PARTY_NOTICES.md：SheetJS、WPPConnect/WA-JS、Mammoth）
```

新增文件必须放在上述对应目录中；如需新增目录，先说明理由。

## 开发流程

- 按阶段开发。每完成一个阶段：
  1. 列出本阶段新增 / 修改了哪些文件；
  2. 给出手动测试步骤（如何加载扩展、点哪里、预期看到什么）；
  3. **停下来，不要自行进入下一阶段**，等待确认。
- 只做当前阶段要求的内容，不提前实现后续功能。
- 自测（Node 22+，在项目根目录运行）：
  - `node -e "import('./shared/phone.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/csv.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/template.js').then(m => m.runSelfTests())"`
  - `node -e "import('./background/scheduler.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/replies.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/logger.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/followup.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/events.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/scripts.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/zip.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/coop-detect.js').then(m => m.runSelfTests())"`
  - `node -e "import('./datasource/feishu-sheet.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/ai.js').then(m => m.runSelfTests())"`
  - `node -e "import('./scripts/ai-import.js').then(m => m.runSelfTests())"`
  - `node -e "import('./shared/desktop-export.js').then(m => m.runSelfTests())"`
- 第三方库只能放进 `vendor/` 随插件打包，不能运行时从网上加载（MV3 禁止远程代码）；同时更新 `vendor/README.md`（版本、来源、校验值）和 `THIRD_PARTY_NOTICES.md`（许可证）。

## Git 与发布

- 仓库：https://github.com/ziwen52/whatsapp-outreach-extension（公开），默认分支 `main`。
- 每完成一个阶段：提交代码（提交信息用中文写清楚做了什么），并推送到 GitHub。
- **绝不提交任何凭证或客户数据**：不提交 `.env`、令牌、密钥、真实手机号、导出的 CSV 等。测试数据只用明显虚构的号码。提交前检查 `git status` / `git diff --staged`。
- 每个阶段在 `CHANGELOG.md` 的「未发布」小节记录改动，并把 `manifest.json` 的 `version` 次版本号加一（阶段 N → 0.N.0），同时把「未发布」内容移到对应版本小节。
- 发版：把「未发布」内容移到 `## [x.y.z] - YYYY-MM-DD` 小节，把 `manifest.json` 的 `version` 改为同一版本号，提交后推送 `vx.y.z` 标签。`.github/workflows/release.yml` 会校验版本号、打包运行所需文件并创建 Release。
- 新增扩展运行所需的顶层目录时，要同步加入 `release.yml` 的打包白名单。
