# 更新日志

本文件记录每个版本的改动。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

发布流程：先在下方新增 `## [x.y.z] - YYYY-MM-DD` 小节，并把 `manifest.json` 的 `version` 改成同一版本号，然后推送 `vx.y.z` 标签。Release 说明会自动取对应小节的内容。

## [未发布]

## [0.5.0] - 2026-12-01

### 新增
- 阶段 5：自动回复 + 回复识别
  - 回复识别：收到客户消息后，数据表里这个号码的记录改为「已回复」并写入「最后回复时间」（不论是否开启自动回复）。
  - 新消息监听：wa-js 驱动用 `WPP.on('chat.new_message')` 接收所有对话的新消息（@lid 隐藏号码的对话用 `WPP.contact.getPnLidEntry` 查号码）；DOM 驱动用 MutationObserver 监听当前打开的对话和聊天列表未读标记，并在侧边栏建议切到 wa-js。只处理对方发来的单聊消息。
  - 设置页话术库编辑器：关键词（多个、逗号分隔、不区分大小写）+ 回复内容 + 开关；支持「关键词 → 回复内容」批量导入；可选的客户首次回复兜底话术。
  - 自动回复规则：同一客户同一规则只回复一次；回复前随机等待 20~60 秒；每小时上限（默认 10 条，可设置）；默认只回复数据表里有记录的号码（可关闭）；账号封禁状态下不回复并清空待回复。
  - DOM 驱动只回复当前打开的该客户对话，且不打断发送队列、不覆盖输入框里的草稿。
  - 侧边栏最上方加自动回复总开关（默认关闭），显示近一小时回复数 / 上限、待回复数和最近 5 条自动回复记录。


## [0.4.0] - 2026-12-01

### 新增
- 阶段 4：可切换的发送驱动，新增 wa-js 驱动（试验性）
  - 发送逻辑抽象为驱动接口（`isReady`、`checkNumber`、`sendText`、`onIncomingMessage`），放在 `content/drivers/`：`dom-driver.js`（原 DOM 方式）和 `wajs-driver.js`（WPPConnect/WA-JS）。
  - wa-js 4.8.5（Apache-2.0）随插件打包在 `vendor/wppconnect-wa.js`，由后台用 `chrome.scripting.executeScript`（MAIN world）注入；与扩展之间用带固定标识的 `window.postMessage` 通信。
  - wa-js 方式：发送用 `WPP.chat.sendTextMessage`（等到「已发出」），号码是否注册用 `WPP.contact.queryExists`，断点续发核对用 `WPP.chat.getMessages`，人工模式用 `WPP.chat.openChatBottom` + `WPP.chat.setInputText` 填好内容；均已对照该版本核对。不刷新页面。
  - 设置页新增「发送驱动」：DOM（默认）/ wa-js（试验）。wa-js 初始化失败、缺少所需函数或连续出错 3 次自动切回 DOM 并在侧边栏提示。
  - 选用 wa-js 时监听 `conn.stream_mode_changed`：出现 TOS_BLOCK / SMB_TOS_BLOCK 等封禁状态立即停止所有发送，侧边栏醒目提示，解除提示前不能开始。
  - 隐私：注入前关闭 wa-js 默认开启的 Google Analytics 统计和第三方链接预览服务器。
  - 「检查页面元素」同时显示 wa-js 版本、就绪状态、连接状态和所需函数是否齐全。
  - 新增 `scripting` 权限；新增 `THIRD_PARTY_NOTICES.md`。


## [0.3.0] - 2026-11-30

### 新增
- 项目说明（CLAUDE.md）、README、MIT 许可证、更新日志。
- GitHub Actions 发布流程：推送 `v*` 标签时自动打包扩展并创建 Release。
- 阶段 1：项目骨架与内置数据表
  - manifest（MV3）：点击扩展图标打开侧边栏；设置页（数据源选择）。
  - 统一数据源接口 `datasource/index.js`，以及本地实现 `datasource/local.js`（chrome.storage.local，写入通过跨页面锁串行执行）。
  - 数据表页面：粘贴导入、CSV 导入/导出（UTF-8 带 BOM，兼容 GBK 编码的 CSV）、按状态筛选、按号码搜索、单元格编辑、多选删除、改回「待发送」。
  - 导入时按清洗后的号码去重，显示「新增 / 重复 / 不合格」统计；不合格号码导入后标记为「失败」并写明原因。
  - 号码清洗与校验 `shared/phone.js`、CSV 解析与生成 `shared/csv.js`，均带自测。
  - 侧边栏：待发送数量（自动刷新）和「打开数据表」按钮。
- 阶段 2：WhatsApp 单条发送（人工确认模式）
  - 选择器集中在 `content/selectors.js`，每项多个备选，并提供 `checkSelectors()` 自检；侧边栏可一键「检查页面元素」。
  - `content/whatsapp-driver.js`：`waitFor`、`openChat`（/send 链接）、打开结果判断（成功 / 号码未注册 WhatsApp / 页面超时 / 未登录）、预填失败时用 `execCommand('insertText')` 补写、`detectSent` 确认消息已发出。
  - 后台发送队列：开始 → 发送中 → 打开对话并填好内容 → 用户按回车 → 确认发出 → 写回已发送、发送时间、已发内容 → 自动下一条；支持跳过、停止。运行状态存在 storage，页面刷新、service worker 重启、浏览器重启后都能正确恢复。
  - 侧边栏：当前客户（名字 + 号码）、开场白预览、今日已发数量、「开始 / 跳过 / 停止」。
  - 开场白模板 `shared/template.js`：支持 `{客户名}` 等变量和默认称呼；设置页可编辑多条模板（单独一行 `---` 分隔，随机选一条）；记录的「话术模板」列优先。
  - 不会自动点击发送，需要用户自己按回车。
- 阶段 3：发送队列、三种模式、节奏控制、断点续发
  - 侧边栏模式切换：人工确认 / 批次半自动 / 全自动；切到全自动需在风险提示中勾选确认。
  - 自动发送：填好内容后点击发送按钮，再确认聊天记录里出现并已发出；批次半自动每发完一批暂停等「继续」，全自动批间自动休息。
  - 设置页节奏参数：每条间隔（默认 45~90 秒，另加 ±20% 抖动）、每批数量（8）、批间休息（10~20 分钟）、每日上限（40）、单次会话上限（20）、允许发送时间段（09:00–20:00）。
  - `background/scheduler.js` 用 chrome.alarms 安排下一条和看门狗，service worker 被回收也不影响。
  - 断点续发、绝不重复发送：可能已发出的记录先打开对话核对聊天记录，已有则标「已发送」，没有才重新发送。
  - 安全阀：连续失败 3 次自动暂停；达到每日上限 / 会话上限停止，每日计数第二天自动清零；同号码已有「已发送」记录自动跳过。
  - 状态机：待发送 → 发送中 → 已发送 / 失败；页面超时等可恢复失败自动重试 1 次，号码未注册不重试。
  - 侧边栏显示今日已发 / 上限、本次会话 / 上限、队列剩余、下一条预计时间、最近 10 条结果。
  - 数据表支持导入 .xlsx（SheetJS 0.20.3，随插件打包在 `vendor/`）。
