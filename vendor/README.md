# 第三方库

MV3 不允许运行时加载远程代码，第三方库都放在这里随插件一起打包。

| 文件 | 来源 | 版本 | 许可证 |
|---|---|---|---|
| `xlsx.js` | SheetJS 官方 CDN：https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs（ES module 版，改名为 .js 以确保扩展按 JavaScript 类型加载，内容未改动） | 0.20.3 | Apache-2.0（见 `LICENSE-sheetjs.txt`） |

| `wppconnect-wa.js` | npm 包 `@wppconnect/wa-js@4.8.5` 的 `dist/wppconnect-wa.js`（已构建好的文件，内容未改动） | 4.8.5（声明支持 WhatsApp Web `>=2.3000.1038792969-alpha`） | Apache-2.0（见 `LICENSE-wa-js.txt`；其中打包的其他开源组件见 `wppconnect-wa.js.LICENSE.txt`） |
| `mammoth.browser.min.js` | npm 包 `mammoth@1.13.0` 的 `mammoth.browser.min.js`（已构建好的浏览器版，内容未改动） | 1.13.0 | BSD-2-Clause（见 `LICENSE-mammoth.txt`；其中打包了 JSZip、underscore、@xmldom/xmldom、xmlbuilder、lop、base64-js、dingbat-to-unicode，均为 MIT 等宽松许可证） |

`xlsx.js` SHA-256：`1a0fb062ee9781b13f6687371b202aaefc53b6ce55b530c027e01f9c087b77db`

`wppconnect-wa.js` SHA-256：`52055572c663e873c180b01de2c6cfb137cf29aca51109c2e573a2c0fe5cf442`
`mammoth.browser.min.js` SHA-256：`92914a3708cfdf1e62cb553d1856a7fedab21da83d8ee82845de2f897b368cab`
（npm 包 integrity：`sha512-2cawcYFcP7ISfXbBcL9lmVgTNWo88v/52ND1gnywHtVT/pX0//puPnf0iMPV9ZgmuvNOE+zkIhDgZ9M2c2dDDg==`）

wa-js 的 npm 包 integrity：`sha512-donWclArStdlreJGo0fbtlILwBeI9H7PIwFBsa//g9zh1KIn/rUQuHQPYW9aghorkQVSevn69imrFjprLUOmGg==`，已与 registry.npmjs.org 核对一致。

wa-js 默认会向 Google Analytics 上报使用统计，并把消息里的链接发给第三方链接预览服务器。本插件注入前写入 `window.WPPConfig`（见 `background/injector.js`）关闭这两项，发送时也传 `linkPreview: false`。升级 wa-js 时需重新核对这些配置项和 `content/drivers/wajs-bridge.js` 里用到的函数。

升级 SheetJS 时从 https://cdn.sheetjs.com/ 下载新版本替换；升级 wa-js 时用 `npm pack @wppconnect/wa-js@<版本>` 取出 `dist/wppconnect-wa.js`。替换后更新上表、校验值和 `THIRD_PARTY_NOTICES.md`。不要用 npm 上的 `xlsx` 包（停留在 0.18.5，有已知漏洞）。

mammoth 只在「话术管理」页导入 .docx 时使用：在本机把文档转成 HTML（图片转成 data URI），不联网。它打包的 underscore 里有 `new Function`（`_.template`），mammoth 不调用，扩展页面的 CSP 下也不会执行。升级时用 `npm pack mammoth@<版本>` 取出 `mammoth.browser.min.js`。
