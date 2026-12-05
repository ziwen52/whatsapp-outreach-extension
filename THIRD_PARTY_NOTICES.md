# 第三方软件声明

WhatsApp 建联助手本身以 MIT 许可证发布（见 [LICENSE](LICENSE)）。插件随附以下第三方软件，它们各自适用自己的许可证。文件存放在 `vendor/` 目录，版本和来源见 [vendor/README.md](vendor/README.md)。

## WPPConnect/WA-JS

- 文件：`vendor/wppconnect-wa.js`（npm 包 `@wppconnect/wa-js` 4.8.5 的 `dist/wppconnect-wa.js`，未修改）
- 项目：https://github.com/wppconnect-team/wa-js
- 版权：Copyright 2021 WPPConnect Team
- 许可证：Apache License 2.0，全文见 `vendor/LICENSE-wa-js.txt`
- 该文件内打包的其他开源组件的版权与许可声明见 `vendor/wppconnect-wa.js.LICENSE.txt`
- 用途：wa-js 发送驱动（试验性，可在设置里关闭）。插件注入时关闭了其默认的 Google Analytics 统计和第三方链接预览服务器。

## SheetJS Community Edition

- 文件：`vendor/xlsx.js`（SheetJS 官方 CDN 的 `xlsx.mjs` 0.20.3，改名为 `.js`，内容未修改）
- 项目：https://sheetjs.com/
- 版权：Copyright (C) 2012-present SheetJS LLC
- 许可证：Apache License 2.0，全文见 `vendor/LICENSE-sheetjs.txt`
- 用途：数据表页面导入 .xlsx 文件。

## Mammoth

- 文件：`vendor/mammoth.browser.min.js`（npm 包 `mammoth` 1.13.0 的浏览器版，未修改）
- 项目：https://github.com/mwilliamson/mammoth.js
- 版权：Copyright (c) 2013, Michael Williamson
- 许可证：BSD 2-Clause，全文见 `vendor/LICENSE-mammoth.txt`
- 该文件内打包的其他开源组件：JSZip（MIT 或 GPLv3 双许可，此处按 MIT 使用）、underscore（MIT）、@xmldom/xmldom（MIT）、xmlbuilder（MIT）、lop（BSD-2-Clause）、base64-js（MIT）、dingbat-to-unicode（BSD-2-Clause）
- 用途：话术管理页导入 .docx 文档（提取文字和内嵌图片）。

---

WhatsApp 是 WhatsApp LLC / Meta Platforms, Inc. 的商标。本插件与 WhatsApp、Meta、WPPConnect、SheetJS 均无关联，也未获得其认可。
