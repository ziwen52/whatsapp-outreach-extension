# 更新日志

本文件记录每个版本的改动。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

发布流程：先在下方新增 `## [x.y.z] - YYYY-MM-DD` 小节，并把 `manifest.json` 的 `version` 改成同一版本号，然后推送 `vx.y.z` 标签。Release 说明会自动取对应小节的内容。

## [未发布]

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
