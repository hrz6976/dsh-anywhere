# 交接记录 — 171510 · gpt · integrated-browser-drivers

## 已有背景

原有无头 Chromium 通过两个专有入口连接 Edge.js 和 Python。用户希望 Agent 使用通用命令和库，保留 Puppeteer，且沿用内置 Edge.js。

## 本次完成

- [x] 打包 Playwright 1.66.0、Python 绑定、Puppeteer 26.2.0 和命令行入口，移除两个专有命令。
- [x] 将 Linux 启动器、协议转发和运行时适配集中到 `src/worker/modules/chromium/`。构建时检查每个上游补丁的匹配次数。
- [x] 修复 Edge.js 在显示版本和帮助后继续解析参数的问题，保留非法参数的非零状态。
- [x] 在 `tests/vm-wasm-bridges.spec.ts` 验证三个入口访问沙箱内 HTTP 页面，点击、执行代码并生成相同 PNG。

## 当前状态

| 文件 | 改动 |
| --- | --- |
| `scripts/pack-chromium.ts`、`prebuilds/chromium.tar.gz.*` | 149161327 字节的单包，包含共享驱动和浏览器 |
| `src/worker/vm/boot.ts`、`package-install.ts` | 接入 Node 预加载和 Python 搜索目录 |
| `README.md` | 新增三种调用示例 |

组件和应用构建、预构建校验、4 项单元测试、Chromium 和 2 项普通 Node 端到端测试均通过。重新生成的驱动与归档逐字节一致。

## 关键决策

Linux 在原沙箱内以 guest 身份运行 Chromium。Edge.js 通过 CDP 管道控制页面，Python 通过相同驱动执行。CLI 每次启动独立会话，多步操作使用 `playwright-cli run-code`。

## 阻碍及待核实

本地未跟踪的 `tests/unit/remote-transport.test.ts` 引用了缺失的模块和导出。排除该文件后其余 185 个文件通过类型检查。本阶段验证了 Chrome，尚未在 iOS 真机复测。

## 建议下一步

为 Python 和普通 Node 脚本补上首次导入时的自动安装，分别验证冷启动。
