# 第三方库

MV3 不允许运行时加载远程代码，第三方库都放在这里随插件一起打包。

| 文件 | 来源 | 版本 | 许可证 |
|---|---|---|---|
| `xlsx.js` | SheetJS 官方 CDN：https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs（ES module 版，改名为 .js 以确保扩展按 JavaScript 类型加载，内容未改动） | 0.20.3 | Apache-2.0（见 `LICENSE-sheetjs.txt`） |

`xlsx.js` SHA-256：`1a0fb062ee9781b13f6687371b202aaefc53b6ce55b530c027e01f9c087b77db`

升级时从 https://cdn.sheetjs.com/ 下载新版本替换，并更新上表。不要用 npm 上的 `xlsx` 包（停留在 0.18.5，有已知漏洞）。
