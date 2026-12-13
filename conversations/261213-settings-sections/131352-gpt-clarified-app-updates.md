# 交接记录 — 131352 · GPT · clarified-app-updates

## 继承的上下文

用户确认 DSH Anywhere 的版本更新应放在「通用设置」。前一提交 `9b36e51` 已将更新行放入「版本与更新」，但行标题「浏览器版本」可能被理解为浏览器自身的版本。

## 本轮工作

- [x] 先改设置和 PWA 测试，确认原界面无法在「版本与更新」中找到 DSH Anywhere。
- [x] 当前版本显示为 DSH Anywhere 加构建号。用户选择「稍后」后，仍可在同一行查看待启用版本和执行重载。
- [x] 覆盖离线重载前后的当前版本显示，并确认原独立设置入口未出现。

## 当前状态与验证

`npm run typecheck` 和 `npm run build` 通过。Chrome 与 WebKit 模拟 iPhone 13 分别跑通 settings 和 PWA 更新用例，共 4 项。已验证离线重载后工作区文件保留。提交时尚未验证本次生产部署。

## 关键决策

继续使用上游的 `settings.general.group.updates.item` 插槽，中文和英文界面都显示产品名。保留已有的更新检查、后台下载和重载逻辑。

## 阻塞

无。

## 后续任务与建议下一步

推送 main 后检查 CI 和生产部署，对照线上首页、Service Worker 的构建号与 CI 构建结果。
