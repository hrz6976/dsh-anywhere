# 交接记录 — 131341 · GPT · refactored-settings-sections

## 继承的上下文

浏览器扩展原先把组网、主机、存储和应用更新放在「DSH Anywhere」同一页。用户希望按「网络」「主机」「数据」拆分入口，并把「通用设置」中的数据管理一起移到「数据」。

## 本轮工作

- [x] 先更新 Playwright 和 Tailscale 命令行测试，在原实现上复现入口和帮助路径不符合预期的问题。
- [x] 在通用设置之后依次注册三个页面及其图标，移除原「DSH Anywhere」入口。网络包含公网出口和组网，主机包含 SSH 远程主机和 Linux 沙箱。
- [x] 在数据页保留上游的 Session Log 偏好与 DeepSeek 会话导入，将工作区 ZIP 导入导出、浏览器数据清理放在单独的「工作区与存储」分组。
- [x] 将浏览器版本与更新操作放进「通用设置 → 版本与更新」，同步 README、沙箱命令帮助和网络错误提示。

## 当前状态与验证

- 项目类型检查、上游 ui-settings-general 打包与类型检查、生产构建均通过。已核对干净上游文件应用补丁后的内容，并通过补丁反向检查。
- Tailscale 命令单元测试 8 项通过。Chrome 7 项和 WebKit 模拟 iPhone 13 的 2 项端到端测试通过。
- 验证了设置分组互斥、切页保留 Session Log 选择、会话导入弹窗打开与取消、工作区 ZIP 导入导出、PWA 更新、纯聊天、网络出口切换、沙箱状态和 SSH 主机交互。已查看桌面和手机布局截图。
- 本轮使用隔离浏览器配置，未用真实账号导入历史会话，未运行全量 CI。

## 关键决策

在 `plugins/browser-workspace/src/client.tsx` 继续使用上游设置插槽。上游补丁仅移除通用页对 DataGroup 的注册和对应导入。「数据」接管 `settings.general.group.data.item`，沿用原控件、偏好键和导入逻辑。「主机」仍读取 Tailscale 状态，便于从已连接设备添加 SSH 主机。浏览器更新与应用版本信息放在一起，保留原更新提示及加载时机。

## 阻塞

无。

## 后续任务与建议下一步

更新 vendored DeepSeek Harness 时，复核数据项和版本更新的插槽名称，并在 Chrome 和 WebKit 复跑 settings 与 PWA 更新用例。
