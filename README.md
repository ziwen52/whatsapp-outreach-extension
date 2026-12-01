# WhatsApp 建联助手

> 草稿：功能仍在开发中。

一个 Chrome 扩展（Manifest V3）。它从数据表读取客户号码，在 WhatsApp Web（https://web.whatsapp.com）上逐个打开对话、发送开场白，并把发送结果写回数据表。

- 三种发送模式：人工确认（默认，填好内容后由你按回车）、批次半自动、全自动。
- 节奏控制：随机间隔、批次与批间休息、每日上限、单次会话上限、允许发送的时间段；连续失败自动暂停。
- 断点续发：中断后先核对聊天记录，绝不重复发送。
- 回复识别与自动回复：客户回复后自动把记录标为「已回复」；可按关键词话术自动回复（默认关闭，每小时有上限，同一规则对同一客户只回复一次）。
- 两种发送驱动：DOM（默认，模拟页面操作）和 wa-js（试验，基于 [WPPConnect/WA-JS](https://github.com/wppconnect-team/wa-js)，不刷新页面）；wa-js 出错时自动切回 DOM，检测到账号封禁状态立即停止发送。
- 数据源：第一版使用插件内置的本地数据表（支持粘贴、CSV、Excel 导入），计划以后接入飞书电子表格。
- 数据表列：手机号、客户名、公司、国家、话术模板、状态、发送时间、已发内容、失败原因、最后回复时间、备注。

## 安装

1. 打开本仓库的 [Releases](https://github.com/ziwen52/whatsapp-outreach-extension/releases) 页面，下载最新版本的 `whatsapp-outreach-extension-<版本号>.zip`。
2. 把 zip 解压到一个固定的文件夹（之后不要删除或移动这个文件夹）。
3. 在 Chrome 地址栏打开 `chrome://extensions`。
4. 打开右上角的「开发者模式」。
5. 点击「加载已解压的扩展程序」，选择刚才解压出来的文件夹（即包含 `manifest.json` 的那一层）。

升级时，下载新版本 zip 解压覆盖原文件夹，然后在 `chrome://extensions` 里点击该扩展的「重新加载」按钮。

## 免责声明

- 本工具**不是** WhatsApp 或 Meta 的官方工具，与其没有任何关联。
- 使用自动化方式发送消息**可能违反 WhatsApp 服务条款**，并可能导致账号被限制或封禁。
- 请只联系同意接收你消息的对象，并遵守所在地关于营销信息和个人数据的法律法规。
- 使用本工具产生的一切风险和后果由使用者自行承担，作者不承担任何责任。

## 许可证

[MIT](LICENSE)。

本插件随附以下第三方库，均为 Apache-2.0 许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [vendor/README.md](vendor/README.md)：

- [SheetJS](https://sheetjs.com/)（`vendor/xlsx.js`）：读取 Excel 文件。
- [WPPConnect/WA-JS](https://github.com/wppconnect-team/wa-js)（`vendor/wppconnect-wa.js`）：wa-js 发送驱动。本插件注入它时关闭了其默认的 Google Analytics 统计和第三方链接预览服务器。
