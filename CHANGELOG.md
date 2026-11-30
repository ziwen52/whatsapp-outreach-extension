# 更新日志

本文件记录每个版本的改动。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

发布流程：先在下方新增 `## [x.y.z] - YYYY-MM-DD` 小节，并把 `manifest.json` 的 `version` 改成同一版本号，然后推送 `vx.y.z` 标签。Release 说明会自动取对应小节的内容。

## [未发布]

### 新增
- 项目说明（CLAUDE.md）、README、MIT 许可证、更新日志。
- GitHub Actions 发布流程：推送 `v*` 标签时自动打包扩展并创建 Release。
